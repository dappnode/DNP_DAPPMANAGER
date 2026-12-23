import { eventBus } from "@dappnode/eventbus";
import { params } from "@dappnode/params";
import { ComposeFileEditor } from "@dappnode/dockercompose";
import { PortMapping } from "@dappnode/types";
import { mapValues, once } from "lodash-es";
import { getContainersStatus, dockerComposeUpPackage, listPackage } from "@dappnode/dockerapi";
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

  const compose = new ComposeFileEditor(dnp.dnpName, dnp.isCore);
  const services = compose.services();
  const previousPortMappings = mapValues(services, (service) => service.getPortMappings());

  for (const [serviceName, portMappings] of Object.entries(portMappingsByService)) {
    const service = services[serviceName];
    if (!service) throw Error(`No service ${serviceName} in dnp ${dnpName}`);
    if (options && options.merge) service.mergePortMapping(portMappings);
    else service.setPortMapping(portMappings);
  }

  compose.write();

  // Read it only once, before the first `up`: if that one fails it may leave containers created
  const containersStatus = once(() => getContainersStatus({ dnpName }));

  const dockerComposeUpOptions = (packageInstalledHasPid(compose.compose) && { forceRecreate: true }) || {};

  try {
    await dockerComposeUpPackage({
      composeArgs: { dnpName },
      upAll: false,
      containersStatus,
      dockerComposeUpOptions
    });
  } catch (e) {
    if (e.message.toLowerCase().includes("port is already allocated")) {
      // Rollback port mappings are re-up
      for (const [serviceName, portMappings] of Object.entries(previousPortMappings))
        if (services[serviceName]) services[serviceName].setPortMapping(portMappings);
      compose.write();

      await dockerComposeUpPackage({
        composeArgs: { dnpName },
        upAll: false,
        containersStatus,
        dockerComposeUpOptions
      });

      // Try to get the port colliding from the error
      const ipAndPort = (e.message.match(/(?:Bind for)(.+)(?:failed: port is already allocated)/) || [])[1];
      const collidingPortNumber = (ipAndPort || "").split(":")[1] || "";

      // Throw error
      throw Error(
        `${
          collidingPortNumber ? `Port ${collidingPortNumber} is already mapped` : "Port collision"
        }. Reverted port mapping update`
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
