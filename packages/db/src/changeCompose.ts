import { COMPOSE_REVERTED, dockerComposeUpPackage } from "@dappnode/dockerapi";
import { ComposeFileEditor } from "@dappnode/dockercompose";
import { ContainersStatus } from "@dappnode/types";
import { getDockerComposePathSmart } from "@dappnode/utils";
import { pendingStarts } from "./pendingStarts.js";
import { readServicesToStart } from "./readServicesToStart.js";
import { recordPendingStart } from "./servicesToStart.js";

/**
 * Changes the compose file of a package and ups it, see `editCompose` of `dockerComposeUpPackage`.
 * It records the services that run: they are started later if the dappmanager restarts meanwhile, or
 * if they can't be started with the previous compose file either
 *
 * @param upAll Start also the services that are stopped
 */
export async function changeCompose({
  dnpName,
  editCompose,
  upAll = false,
  forceRecreate = false
}: {
  dnpName: string;
  editCompose: () => void;
  upAll?: boolean;
  forceRecreate?: boolean;
}): Promise<void> {
  let isEdited = false;
  /** If not, there may be a record of another operation */
  let isRecorded = false;
  /** Whether an operation before this one left services to start */
  let hasLeftOver = false;
  /** Without the ones that only this change starts */
  let previousServices: string[] = [];

  const readAndRecord = async (): Promise<ContainersStatus> => {
    const { containersStatus, forgetMark } = await readServicesToStart(dnpName, "change");
    // The same services as `dockerComposeUpPackage` starts
    const { services } = ComposeFileEditor.readFrom(getDockerComposePathSmart(dnpName));
    const serviceNames = Object.keys(services);
    previousServices = serviceNames.filter((name) => containersStatus[name]?.targetStatus !== "stopped");
    hasLeftOver = Boolean(pendingStarts.get(dnpName));
    const servicesToStart = upAll ? serviceNames : previousServices;
    isRecorded = recordPendingStart(dnpName, { services: servicesToStart, reason: "change" }, forgetMark);
    return containersStatus;
  };

  /** A client change does not wait for this one to record that it replaces the package */
  const isOwnRecord = (): boolean => isRecorded && pendingStarts.get(dnpName)?.reason === "change";

  try {
    await dockerComposeUpPackage({
      composeArgs: { dnpName },
      upAll,
      containersStatus: readAndRecord,
      editCompose: () => {
        editCompose();
        isEdited = true;
      },
      dockerComposeUpOptions: { forceRecreate }
    });
    if (isOwnRecord()) pendingStarts.remove(dnpName);
  } catch (e) {
    if (isOwnRecord()) {
      // Without an edit the containers were not touched
      const isStopped = isEdited ? !e.message.endsWith(COMPOSE_REVERTED) : hasLeftOver;
      if (isStopped && previousServices.length > 0) {
        pendingStarts.set(dnpName, { services: previousServices, reason: "change" });
        pendingStarts.setInterrupted(dnpName);
      } else pendingStarts.remove(dnpName);
    }
    throw e;
  }
}
