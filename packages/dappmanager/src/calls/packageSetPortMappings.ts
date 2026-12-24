import { eventBus } from "@dappnode/eventbus";
import { params } from "@dappnode/params";
import { ComposeFileEditor } from "@dappnode/dockercompose";
import { PortMapping } from "@dappnode/types";
import {
  COMPOSE_REVERTED,
  COMPOSE_REVERTED_NOT_STARTED,
  getContainersStatus,
  dockerComposeUpPackage,
  listPackage
} from "@dappnode/dockerapi";
import { packageInstalledHasPid } from "@dappnode/utils";

/**
 * Updates the .env file of a package. If requested, also re-ups it
 */
export async function packageSetPortMappings({
  dnpName,
  portMappingsByService,
  options
}: {
  dnpName: string;
  portMappingsByService: { [serviceName: string]: PortMapping[] };
  options?: { merge: boolean };
}): Promise<void> {
  if (!dnpName) throw Error("kwarg id must be defined");
  if (!portMappingsByService) throw Error("kwarg portMappingsByService must be defined");

  if (dnpName === params.dappmanagerDnpName) throw Error("Can not edit DAPPMANAGER ports");

  const dnp = await listPackage({ dnpName });

  const editCompose = (): void => {
    const compose = new ComposeFileEditor(dnp.dnpName, dnp.isCore);
    const services = compose.services();

    for (const [serviceName, portMappings] of Object.entries(portMappingsByService)) {
      const service = services[serviceName];
      if (!service) throw Error(`No service ${serviceName} in dnp ${dnpName}`);
      if (options && options.merge) service.mergePortMapping(portMappings);
      else service.setPortMapping(portMappings);
    }

    compose.write();
  };

  try {
    await dockerComposeUpPackage({
      composeArgs: { dnpName },
      upAll: false,
      containersStatus: () => getContainersStatus({ dnpName }),
      editCompose,
      dockerComposeUpOptions: {
        forceRecreate: packageInstalledHasPid(new ComposeFileEditor(dnp.dnpName, dnp.isCore).compose)
      }
    });
  } catch (e) {
    if (e.message.toLowerCase().includes("port is already allocated")) {
      // Try to get the port colliding from the error
      const ipAndPort = (e.message.match(/(?:Bind for)(.+)(?:failed: port is already allocated)/) || [])[1];
      const collidingPortNumber = (ipAndPort || "").trim().split(":")[1] || "";

      const outcome = [COMPOSE_REVERTED_NOT_STARTED, COMPOSE_REVERTED].find((text) => e.message.includes(text));

      // Throw error
      throw Error(
        [collidingPortNumber ? `Port ${collidingPortNumber} is already mapped` : "Port collision", outcome]
          .filter(Boolean)
          .join(". ")
      );
    }
    // Any other error must reach the caller: the new port mappings were not applied
    throw e;
  }

  // Emit packages update
  eventBus.requestPackages.emit();
  eventBus.packagesModified.emit({ dnpNames: [dnpName] });

  // Trigger a natRenewal update to open ports if necessary
  eventBus.runNatRenewal.emit();
}
