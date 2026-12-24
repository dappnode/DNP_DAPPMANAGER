import * as db from "@dappnode/db";
import { dockerComposeUpPackage, getContainersStatus } from "@dappnode/dockerapi";
import { ComposeEditor } from "@dappnode/dockercompose";
import { logs } from "@dappnode/logger";
import { ContainersStatus, InstallPackageData, InstallPackageDataPaths } from "@dappnode/types";
import { getDockerComposePathSmart } from "@dappnode/utils";
import { isEqual } from "lodash-es";

/** Reads the services an install or update has to start, see `readServicesToStart` of the db */
export async function readServicesToInstall(pkg: InstallPackageData): Promise<void> {
  Object.assign(pkg, await db.readServicesToStart(pkg.dnpName, "install"));
}

/**
 * The services an install or update has to start, for the `up` that starts them. If they are outdated by
 * then, only the containers that run: the others may have just been created, which looks like stopped
 */
export async function getServicesToStart({
  dnpName,
  containersStatus,
  forgetMark
}: InstallPackageDataPaths): Promise<ContainersStatus> {
  const isForgotten = forgetMark !== undefined && db.isForgottenSince(dnpName, forgetMark);
  // A client that is being replaced is stopped, and started again by the change if it fails
  const isOutdated = isForgotten || db.pendingStarts.get(dnpName)?.reason === "switch";
  if (isOutdated) return await getContainersStatus({ dnpName });
  // The install failed before `readServicesToInstall`, which adds what an operation before it left to start
  const leftOver = (forgetMark === undefined && db.pendingStarts.getLeftOver(dnpName, "install")) || [];
  return {
    ...containersStatus,
    ...Object.fromEntries(
      leftOver.map((name) => [
        name,
        { targetStatus: "running", dockerTimeout: containersStatus[name]?.dockerTimeout } as const
      ])
    )
  };
}

/** Records the services an install or update has to start, see `db.pendingStarts` */
export function setPendingInstall({
  dnpName,
  compose,
  containersStatus,
  forgetMark = db.getForgetMark()
}: Pick<InstallPackageData, "dnpName" | "compose" | "containersStatus" | "forgetMark">): void {
  // The same services as `dockerComposeUpPackage` starts
  const services = Object.keys(compose.services).filter(
    (serviceName) => containersStatus[serviceName]?.targetStatus !== "stopped"
  );
  db.recordPendingStart(dnpName, { services, reason: "install" }, forgetMark);
}

/** To call when an install or update ends. Keeps what another operation still has to start */
export function removePendingInstall(dnpName: string): void {
  if (db.pendingStarts.get(dnpName)?.reason === "install") db.pendingStarts.remove(dnpName);
}

/** To call when an install or update ends, but its services could not be started */
export function setPendingInstallInterrupted(dnpName: string): void {
  if (db.pendingStarts.get(dnpName)?.reason === "install") db.pendingStarts.setInterrupted(dnpName);
}

/**
 * Starts the services of a package that the dappmanager stopped, creating their
 * containers if necessary. The other services of the package are left as they are.
 */
export async function startPendingServices(dnpName: string): Promise<void> {
  const pendingStart = db.pendingStarts.get(dnpName);
  if (!pendingStart) return;

  const { services } = pendingStart;
  // The user may stop the package meanwhile, or another operation may start
  const isUnchanged = (): boolean => isEqual(db.pendingStarts.get(dnpName), pendingStart);
  const composePath = getDockerComposePathSmart(dnpName);

  await dockerComposeUpPackage({
    composeArgs: { dnpName, composePath },
    upAll: false,
    containersStatus: async () => {
      const currentStatus = await getContainersStatus({ dnpName });
      const servicesToStart = isUnchanged() ? services : [];
      const status: ContainersStatus = {};
      for (const serviceName of Object.keys(ComposeEditor.readFrom(composePath).services)) {
        const { targetStatus = "stopped", dockerTimeout } = currentStatus[serviceName] ?? {};
        status[serviceName] = {
          targetStatus: servicesToStart.includes(serviceName) ? "running" : targetStatus,
          dockerTimeout
        };
      }
      return status;
    },
    dockerComposeUpOptions: {}
  });
  if (!isUnchanged()) return;
  db.pendingStarts.remove(dnpName);
  if (services.length > 0) logs.info(`Started ${services.join(", ")} of ${dnpName} again (${pendingStart.reason})`);
}
