import { getContainersStatus } from "@dappnode/dockerapi";
import { ContainersStatus } from "@dappnode/types";
import { PendingStart, pendingStarts } from "./pendingStarts.js";
import { getForgetMark } from "./servicesToStart.js";

/**
 * Reads which services an operation has to leave running: the ones that run now, and the ones that
 * an operation before it left to start. To call right before it touches the containers, while no
 * other operation of the package is in progress
 */
export async function readServicesToStart(
  dnpName: string,
  reason: PendingStart["reason"]
): Promise<{ containersStatus: ContainersStatus; forgetMark: number }> {
  const forgetMark = getForgetMark();
  const containersStatus = await getContainersStatus({ dnpName });
  for (const serviceName of pendingStarts.getLeftOver(dnpName, reason) ?? [])
    containersStatus[serviceName] = {
      targetStatus: "running",
      dockerTimeout: containersStatus[serviceName]?.dockerTimeout
    };
  return { containersStatus, forgetMark };
}
