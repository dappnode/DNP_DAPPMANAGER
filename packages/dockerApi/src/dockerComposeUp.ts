import fs from "fs";
import { params } from "@dappnode/params";
import { ComposeFileEditor } from "@dappnode/dockercompose";
import { dockerComposeDown, dockerComposeUp, DockerComposeUpOptions } from "./compose/index.js";
import { withComposeLock } from "./composeLock.js";
import { listPackageNoThrow } from "./list/index.js";
import { getDockerTimeoutMax } from "./utils.js";
import { logs } from "@dappnode/logger";
import { ContainersStatus, InstalledPackageData, PackageContainer } from "@dappnode/types";
import { getDockerComposePathSmart, writeFileAtomic } from "@dappnode/utils";

/** End of the error message if the `up` of an edited compose fails and the previous one is put back */
export const COMPOSE_REVERTED = "Reverted the change";
/** Same, if the package can't be started with the previous compose either */
export const COMPOSE_REVERTED_NOT_STARTED = `${COMPOSE_REVERTED}, but the package could not be started again. Please, start it from its page`;

interface ComposeUpArgs {
  dnpName: string;
  composePath?: string;
}

/**
 * docker-compose up but it also
 * - Uses a custom timeout defined by the package developer
 * - Prevents starting stoped containers if any
 * - Prevents concurrent calls for the same composePath: waits for the one in progress
 *
 * @param containersStatus Services to start. Pass a function to read it once no other call is in
 * progress: while a call runs, a container that is being recreated looks like a stopped one
 * @param editCompose Changes the compose file, once no other call is in progress: it must read the
 * file itself. If the `up` fails, puts the previous file back and ups the same services again. The
 * error message tells how that went
 * @param waitIfBusy If false, throws instead of waiting if there is a call in progress
 */
export async function dockerComposeUpPackage({
  composeArgs,
  upAll,
  containersStatus: containersStatusArg,
  editCompose,
  dockerComposeUpOptions,
  waitIfBusy
}: {
  composeArgs: ComposeUpArgs;
  upAll: boolean;
  containersStatus?: ContainersStatus | (() => Promise<ContainersStatus>);
  editCompose?: () => void;
  dockerComposeUpOptions?: DockerComposeUpOptions;
  waitIfBusy?: boolean;
}): Promise<void> {
  if (!composeArgs.composePath) composeArgs.composePath = getDockerComposePathSmart(composeArgs.dnpName);
  const { dnpName, composePath } = composeArgs;
  if (!fs.existsSync(composePath)) {
    throw Error(`No docker-compose found for ${dnpName} at ${composePath}`);
  }

  const up = async (containersStatus?: ContainersStatus, startAll = upAll): Promise<void> => {
    // TODO: restartDappmanagerPatch should be placed here. Its not placed in this module
    // because it adds a lot of complexity to create a new module for it.

    // Add timeout option if not previously specified
    const timeout = containersStatus ? getDockerTimeoutMax(Object.values(containersStatus)) : undefined;
    if (timeout && dockerComposeUpOptions && !dockerComposeUpOptions.timeout) dockerComposeUpOptions.timeout = timeout;

    // Check for any service in 'removing' state before proceeding
    const dnpData: InstalledPackageData | null = await listPackageNoThrow({ dnpName });
    if (dnpData && dnpData.containers) {
      const removingContainers = dnpData.containers.filter(c => c.state === "removing");
      if (removingContainers.length > 0) {
        const serviceNames = removingContainers.map(c => c.serviceName).join(", ");
        logs.warn(`dockerComposeUpPackage: Cannot proceed, services in 'removing' state: ${serviceNames}`);
        throw new Error(`dockerComposeUpPackage: Cannot proceed, services in 'removing' state: ${serviceNames}`);
      }
    }

    // Check the current status of package's container if any
    const serviceNames: string[] = readComposeServiceNames(composePath);
    const servicesToStart = serviceNames.filter(
      (serviceName) => containersStatus && containersStatus[serviceName]?.targetStatus !== "stopped"
    );
    
    try {
      if (startAll || serviceNames.length === servicesToStart.length || dnpName === params.coreDnpName) {
        // Run docker-compose up on all services for:
        // - packages with all services running
        // - core package, it must be executed always. No matter the previous status
        await dockerComposeUp(composePath, dockerComposeUpOptions);
      } else {
        // If some services are not running, first create the containers
        // then start only those that are running
        await dockerComposeUp(composePath, {
          ...dockerComposeUpOptions,
          noStart: true
        });
        if (servicesToStart.length > 0) {
          await dockerComposeUp(composePath, {
            ...dockerComposeUpOptions,
            serviceNames: servicesToStart
          });
        }
      }
    } catch (e) {
      if (e.message.includes("Renaming a container with the same name as its current name")) {
        // Catch error: Error response from daemon: Renaming a container with the same name as its current name
        // Ref: https://github.com/docker/compose/issues/6704
        logs.info("Catch error renaming container with the same name");
        // Do compose down and compose up
        await dockerComposeDown(composePath);
        await dockerComposeUp(composePath, dockerComposeUpOptions);
      } else {
        throw e;
      }
    }
  };

  const editAndUp = async (): Promise<void> => {
    // Read it before the first `up`: if that one fails it may leave created containers, which look like stopped ones
    const containersStatus =
      typeof containersStatusArg === "function" ? await containersStatusArg() : containersStatusArg;
    if (!editCompose) return await up(containersStatus);

    const previousCompose = fs.readFileSync(composePath, "utf8");
    editCompose();
    const editedCompose = fs.readFileSync(composePath, "utf8");

    try {
      await up(containersStatus);
    } catch (e) {
      // Not every write waits for its turn, e.g. the one of an install: do not undo the change of another
      if (fs.readFileSync(composePath, "utf8") !== editedCompose) throw e;

      logs.warn(`Error on up of ${dnpName}, reverting the change of its compose file`);
      writeFileAtomic(composePath, previousCompose);
      let outcome = COMPOSE_REVERTED;
      try {
        // As it was before: also without the services that `upAll` was going to start
        await up(containersStatus, upAll && !containersStatus);
      } catch (revertError) {
        logs.error(`Error on up of ${dnpName} with its previous compose file`, revertError);
        outcome = COMPOSE_REVERTED_NOT_STARTED;
      }
      e.message = `${e.message.trim()}. ${outcome}`;
      throw e;
    }
  };

  await withComposeLock(composePath, editAndUp, { waitIfBusy });
}

function readComposeServiceNames(composePath: string): string[] {
  const compose = ComposeFileEditor.readFrom(composePath);
  return Object.keys(compose.services);
}

/**
 * Gather non-essential data for docker-compose up
 * - Check if any container is properly stopped, exited + exitCode === 0
 * - Get its docker timeout
 */
export async function getContainersStatus({
  dnpName,
  dnp
}: {
  dnpName: string;
  dnp?: InstalledPackageData | null;
}): Promise<ContainersStatus> {
  if (!dnp) {
    dnp = await listPackageNoThrow({ dnpName });
  }

  if (!dnp) {
    return {};
  }

  const containersStatus: ContainersStatus = {};

  await Promise.all(
    dnp.containers.map(async (container) => {
      containersStatus[container.serviceName] = {
        targetStatus: await getContainerTargetStatus(container),
        dockerTimeout: container.dockerTimeout
      };
    })
  );

  return containersStatus;
}

/**
 * Given a container current state determine if it should be running or not
 * It is allowed to stop ONLY if
 * - Properly stopped: status === exited && exitCode === 0
 * - Not started: status === created
 * @param container
 */
async function getContainerTargetStatus(container: PackageContainer): Promise<"stopped" | "running"> {
  if (params.corePackagesThatMustBeRunning.includes(container.dnpName)) {
    return "running";
  }

  switch (container.state) {
    // Status exited means that the container has receive a signal to stop or kill the process. Deppending on
    // how the docker container handles the signal it will exit with code 0 or != 0. So it cannot be
    // determined if the container was manually and gracefully stopped or not.

    // When packages are gracefully stopped they might be recreated again by this code
    // and stay in created status, because they won't be stopped. So we must consider
    // a created state as stopped to preserve the user's preference
    case "removing":
    case "exited":
    case "created":
      return "stopped";

    case "dead":
    case "paused":
    case "restarting":
    case "running":
      return "running";
  }
}
