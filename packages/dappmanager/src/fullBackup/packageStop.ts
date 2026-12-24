import * as db from "@dappnode/db";
import { params } from "@dappnode/params";
import { dockerComposeStart, dockerComposeStop, listPackageNoThrow, withComposeLock } from "@dappnode/dockerapi";
import { logs } from "@dappnode/logger";
import { getDockerComposePath } from "@dappnode/utils";
import { InstalledPackageData, PackageContainer } from "@dappnode/types";
import { isEqual, uniq } from "lodash-es";

/**
 * Packages that are never stopped to copy their backup data, even if that
 * makes the copy best-effort: system packages (stopping the VPN or Wi-Fi
 * could cut the admin's own connection mid-backup) and packages the admin
 * may be using to reach this node. Tailscale writes its state atomically,
 * so a live copy of it is consistent anyway.
 */
const NEVER_STOP_FOR_BACKUP = new Set([params.dappmanagerDnpName, "tailscale.dnp.dappnode.eth"]);

export function canStopForBackup(pkg: Pick<InstalledPackageData, "dnpName" | "isCore">): boolean {
  return !pkg.isCore && !NEVER_STOP_FOR_BACKUP.has(pkg.dnpName);
}

/** Starts again exactly the containers a stop took down */
export type RestartPackage = () => Promise<void>;

/** Docker calls, injectable for tests */
export interface PackageStopDocker {
  composeStop: typeof dockerComposeStop;
  composeStart: typeof dockerComposeStart;
  listPackage: typeof listPackageNoThrow;
}

export interface PackageStopOptions {
  startIfInterrupted?: boolean;
  keepStopped?: boolean;
}

const defaultDocker: PackageStopDocker = {
  composeStop: dockerComposeStop,
  composeStart: dockerComposeStart,
  listPackage: listPackageNoThrow
};

/** Runs now, or comes back by itself: docker starts a `restarting` container again */
function isActive(container: Pick<PackageContainer, "running" | "state">): boolean {
  return container.running || container.state === "restarting";
}

/** Services of a package that run now or come back by themselves */
export function activeServices(pkg: Pick<InstalledPackageData, "containers">): string[] {
  return pkg.containers.filter(isActive).map((container) => container.serviceName);
}

/**
 * Gracefully stop a package so its backup data can be copied consistently:
 * databases are closed and validators can no longer sign. Uses
 * `docker compose stop`, which stops dependants before their dependencies
 * and waits for each service's `stop_grace_period`; a manifest
 * `dockerTimeout` is passed as the timeout when set.
 *
 * Resolves only once no container of the package runs: returns how to
 * restart it, or null if nothing was running. If the stop fails, the
 * containers it did stop are started again before the error is thrown.
 *
 * @param startIfInterrupted If the package can't be restarted, or the dappmanager
 * restarts before, start it later. Only when its data is just read, and the
 * package is not left stopped afterwards
 * @param keepStopped The package is only restarted if the operation fails: until
 * then nothing else may start it
 */
export async function stopPackageForBackup(
  pkg: Pick<InstalledPackageData, "dnpName" | "isCore">,
  docker: PackageStopDocker = defaultDocker,
  { startIfInterrupted = false, keepStopped = false }: PackageStopOptions = {}
): Promise<RestartPackage | null> {
  const { dnpName } = pkg;
  const composePath = getDockerComposePath(dnpName, pkg.isCore);
  let services: string[] = [];
  let forgotten: db.ForgottenServices | undefined;
  let forgetMark = db.getForgetMark();
  let isRecorded = false;
  let pendingStart: db.PendingStart | undefined;

  const stop = async (): Promise<void> => {
    // `pkg` may have been read long ago
    forgetMark = db.getForgetMark();
    const containers = (await docker.listPackage({ dnpName }))?.containers ?? [];
    // `docker compose start` follows `depends_on` and `pid: service:` order,
    // which starting the containers one by one does not. Naming the services
    // keeps the ones the user had stopped stopped, unless a named one depends
    // on them
    const active = activeServices({ containers });
    services = active;
    if (startIfInterrupted) {
      services = uniq([...active, ...(db.pendingStarts.getLeftOver(dnpName, "backup") ?? [])]);
      isRecorded = db.recordPendingStart(dnpName, { services, reason: "backup" }, forgetMark);
    }
    pendingStart = db.pendingStarts.get(dnpName);

    if (active.length > 0) {
      const timeouts = containers.map((c) => c.dockerTimeout).filter((t): t is number => typeof t === "number");
      await docker.composeStop(composePath, timeouts.length > 0 ? { timeout: Math.max(...timeouts) } : {});
    }
    if (keepStopped) {
      // The user has stopped it at the same time
      if (db.isForgottenSince(dnpName, forgetMark)) services = [];
      // Now that nothing can read that it runs. Also if it was already stopped
      forgotten = db.forgetServicesToStart(dnpName);
    }

    const stopped = await docker.listPackage({ dnpName });
    const stillActive = activeServices({ containers: stopped?.containers ?? [] });
    if (stillActive.length > 0) throw Error(`these services are still running: ${stillActive.join(", ")}`);
  };

  /** A client change does not wait for the restart to record that it replaces the package */
  const isOwnRecord = (): boolean => isRecorded && db.pendingStarts.get(dnpName)?.reason === "backup";

  const isUnchanged = (): boolean =>
    !db.isForgottenSince(dnpName, forgetMark) && isEqual(db.pendingStarts.get(dnpName), pendingStart);

  const start = async (): Promise<void> => {
    // It may have been started, stopped or removed since, or another operation has to start it
    if (!(forgotten ? db.undoForgetServicesToStart(forgotten) : isUnchanged()))
      return logs.info(`Not starting ${dnpName} after its backup, it was changed meanwhile`);
    if (services.length === 0) return;
    await docker.composeStart(composePath, services);
    if (isOwnRecord()) db.pendingStarts.remove(dnpName);
  };
  const restart: RestartPackage = async () => {
    try {
      await withComposeLock(composePath, start);
    } catch (e) {
      // Also if it could not wait any longer for another operation of the package
      if (isOwnRecord()) db.pendingStarts.setInterrupted(dnpName);
      throw e;
    }
  };

  try {
    // Not during an `up` of the package, which could start it after it's stopped
    await withComposeLock(composePath, stop);
  } catch (e) {
    // A stop that failed part-way has taken some containers down
    try {
      await restart();
    } catch (restartError) {
      throw Error(`${e.message}. It could not be started again, start it from its page: ${restartError.message}`);
    }
    throw e;
  }
  return services.length > 0 || forgotten ? restart : null;
}
