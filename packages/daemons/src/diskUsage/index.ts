import * as db from "@dappnode/db";
import { getDockerComposePathSmart, shell, runAtMostEvery, prettyDnpName } from "@dappnode/utils";
import { params } from "@dappnode/params";
import { eventBus } from "@dappnode/eventbus";
import { logs } from "@dappnode/logger";
import { notifications } from "@dappnode/notifications";
import { dockerComposeStart, parseDnpNameFromContainerName, withComposeLock } from "@dappnode/dockerapi";
import { packageInstallInProgress } from "@dappnode/installer";
import { isStakerConfigChanging } from "@dappnode/stakers";
import { Category, Network, Priority, Status } from "@dappnode/types";
import { groupBy } from "lodash-es";
import {
  ContainerStatus,
  getContainersToForget,
  getDiskUsageActions,
  startAgainThreshold,
  thresholds
} from "./getDiskUsageActions.js";

const CORRELATION_ID = "core-disk-usage";
const LIST_TIMEOUT = 60 * 1000; // 1 minute
const START_TIMEOUT = 5 * 60 * 1000; // 5 minutes

/**
 * Commands
 * docker ps --filter "name=DAppNodePackage" --format "{{.Names}}"
 * docker stop $(docker ps --filter "name=DAppNodePackage" -q)
 *
 * docker stop $(docker ps --filter "name=DAppNodePackage" --filter "name=DAppNodeCore-sample.dnp.dappnode.eth" -q)
 */

/**
 * Monitors disk usage of this DAppNode
 * If disk usage reaches a critical level (< 1GB)
 * it will stop all non cores + etchain + ipfs
 * Once there is enough space again, it starts what it stopped
 */
export async function monitorDiskUsage(): Promise<void> {
  try {
    const diskAvailable = await shell(`df -k / | awk 'NR>1 { print $4}'`);
    if (!diskAvailable || typeof diskAvailable !== "string") throw Error("diskAvailable return must be a string");

    const diskAvailableKBytes = parseInt(diskAvailable.trim());
    if (isNaN(diskAvailableKBytes)) throw Error("diskAvailableKBytes must be a number");

    const actions = getDiskUsageActions({
      availableKb: diskAvailableKBytes,
      activeThresholds: thresholds.filter(({ id }) => db.diskUsageThreshold.get(id)).map(({ id }) => id),
      stoppedContainers: readStoppedContainers()
    });

    for (const threshold of actions.stop) {
      /**
       * This is a critical function that has failed in the past. The
       * execution order is critical and should be from more prioritary to
       * less, such as logging
       * - Do not use dnpList, use pure docker commands with filters
       * - Set the active cache first
       * - An error recording the containers must not prevent stopping them
       */

      db.diskUsageThreshold.set(threshold.id, true);

      // Log that the threshold has been triggered
      logs.warn(`Disk usage threshold "${threshold.id}" has been triggered`);

      // Record the containers before stopping them, in case the dappmanager is restarted meanwhile
      const forgetMark = db.getForgetMark();
      const runningContainerNames = await listRunningContainers(threshold.filterCommand);
      recordStoppedContainers({ stopped: runningContainerNames, forgetMark });

      /**
       * Stop the DNPs using a docker filter.
       * Since calling docker stop without containers will throw an error,
       * a try catch will safe guard for that possibility
       * `docker stop $(docker ps --filter "name=DAppNodePackage" -q)`
       * - if there are containers
       *   names: 'DAppNodePackage-hello3\nDAppNodePackage-hello2\nDAppNodePackage-hello'
       * - if there are NOT containers
       *   names: ''
       */
      let names;
      // After an error it's not known which ones were stopped. The next check removes from the
      // record the ones that still run
      let containersToRecord = runningContainerNames;
      const cmd = `docker stop $(docker ps ${threshold.filterCommand} --format "{{.Names}}")`;
      try {
        names = await shell(cmd);
        containersToRecord = names.split(/\r?\n/g).filter(Boolean);
      } catch (e) {
        if (e.message.includes("requires at least 1 argument")) {
          containersToRecord = [];
          logs.warn(`No containers stopped by the "${cmd}" command`);
        } else {
          logs.error("Error stopping containers on disk usage daemon", e);
        }
      }

      // Format the names output to display the exact list of stopped containers
      const stoppedContainerNames = names && typeof names === "string" ? names.split(/\r?\n/g) : [];
      const stoppedDnpNames = stoppedContainerNames.map((name) =>
        name.replace(/(DAppNodePackage-)|(DAppNodeCore-)/g, "")
      );
      const stoppedDnpNameList = stoppedDnpNames.join(", ");

      // Record them again, now with the time they were stopped. Stopping them may take minutes
      const isRecorded = recordStoppedContainers({
        listedBefore: runningContainerNames,
        stopped: containersToRecord,
        forgetMark
      });

      logs.warn(
        `WARNING: DAppNode has stopped ${threshold.containersDescription} (${stoppedDnpNameList}) after the disk space reached a ${threshold.id}`
      );

      await notifications
        .sendNotification({
          title: `Available disk space is less than a ${threshold.id}`,
          dnpName: params.dappmanagerDnpName,
          body: [
            `To prevent your DAppNode from becoming unusable ${threshold.containersDescription} were stopped.`,
            stoppedDnpNames.map((dnpName) => ` - ${prettyDnpName(dnpName)}`).join("\n"),
            isRecorded
              ? `Please, free up enough disk space. They will be started again automatically once there are ${startAgainThreshold.id} available. If you will run validators of these packages on another machine, first remove the package from this one. Otherwise both would run at the same time.`
              : `Please, free up enough disk space and start them again.`
          ].join("\n\n"),
          category: Category.hardware,
          priority: Priority.critical,
          status: Status.triggered,
          isBanner: true,
          isRemote: false,
          correlationId: CORRELATION_ID
        })
        .catch((e) => logs.error("Error sending disk usage notification", e));

      // Emit packages update
      eventBus.requestPackages.emit();
    }

    // If there is again enough free space, allow packages to be stopped
    // if disk space runs out agains
    for (const threshold of actions.rearm) db.diskUsageThreshold.set(threshold.id, false);

    if (actions.stop.length > 0) return;

    // Check the record also while there is not enough space, to notice what the user starts meanwhile
    if (Object.keys(db.diskUsageStoppedContainers.get()).length > 0) {
      const containers = await listContainersStatus();
      forgetHandledContainers(containers);
      if (actions.startAgain) await startStoppedContainers(containers);
    }
  } catch (e) {
    logs.error(`Error monitoring disk usage`, e);
  }
}

/** Never throws, the containers have to be stopped anyway */
function readStoppedContainers(): Record<string, number> {
  try {
    return db.diskUsageStoppedContainers.get();
  } catch (e) {
    logs.error("Error reading the containers stopped on disk usage daemon", e);
    return {};
  }
}

/** Never throws, the containers have to be stopped anyway */
async function listRunningContainers(filterCommand: string): Promise<string[]> {
  try {
    const names = await shell(`docker ps ${filterCommand} --format "{{.Names}}"`, { timeout: LIST_TIMEOUT });
    return names.split(/\r?\n/g).filter(Boolean);
  } catch (e) {
    logs.error("Error listing the containers to stop on disk usage daemon", e);
    return [];
  }
}

/**
 * Adds containers to the ones to start again. Never throws
 * @param listedBefore Containers recorded before the stop, to keep only the ones that were stopped
 * @param forgetMark Taken before listing them: the ones that must stay stopped since then are not added
 * @returns whether there are containers to start again
 */
function recordStoppedContainers({
  listedBefore = [],
  stopped,
  forgetMark
}: {
  listedBefore?: string[];
  stopped: string[];
  forgetMark: number;
}): boolean {
  try {
    const now = Date.now();
    const toStartAgain = stopped.filter((name) => !db.isForgottenSince(name, forgetMark));
    const others = Object.entries(db.diskUsageStoppedContainers.get()).filter(([name]) => !listedBefore.includes(name));
    db.diskUsageStoppedContainers.set({
      ...Object.fromEntries(others),
      ...Object.fromEntries(toStartAgain.map((name) => [name, now]))
    });
    return Object.keys(db.diskUsageStoppedContainers.get()).length > 0;
  } catch (e) {
    logs.error("Error recording the containers stopped on disk usage daemon", e);
    return false;
  }
}

/** Existing containers this daemon may have stopped */
async function listContainersStatus(): Promise<ContainerStatus[]> {
  const format = `{{.Name}} {{.State.Status}} {{.State.StartedAt}} {{.HostConfig.RestartPolicy.Name}} {{index .Config.Labels "com.docker.compose.service"}} {{index .Config.Labels "dappnode.dnp.dnpName"}}`;
  const filter = thresholds[thresholds.length - 1].filterCommand;
  const cmd = `docker inspect --type container --format '${format}' $(docker ps --all --quiet ${filter})`;
  const output = await shell(cmd, { timeout: LIST_TIMEOUT }).catch((e) => {
    if (e.message.includes("requires at least 1 argument")) return ""; // There are no containers
    throw e;
  });

  return output
    .split(/\r?\n/g)
    .filter(Boolean)
    .map((line) => {
      const [name, state, startedAt, restartPolicy, serviceName, dnpName] = line.split(" ");
      const containerName = name.replace("/", "");
      return {
        containerName,
        dnpName: dnpName || parseDnpNameFromContainerName(containerName),
        serviceName,
        restartPolicy,
        state,
        startedAt: Date.parse(startedAt)
      };
    });
}

function forgetHandledContainers(containers: ContainerStatus[]): void {
  const containersToForget = getContainersToForget({
    stoppedContainers: db.diskUsageStoppedContainers.get(),
    containers,
    heldStoppedDnps: db.fullBackupRestoreHeldStopped.get()
  });
  if (containersToForget.length === 0) return;
  logs.info(`Not starting again after the disk was full, already handled: ${containersToForget.join(", ")}`);
  db.forgetDiskUsageStoppedContainers(containersToForget);
}

/**
 * Starts the containers this daemon stopped, once, and sends one notification
 */
async function startStoppedContainers(containers: ContainerStatus[]): Promise<void> {
  const recordedNames = Object.keys(db.diskUsageStoppedContainers.get());
  const existing = containers.filter((c) => recordedNames.includes(c.containerName));

  // An update or a client change recreates containers. Wait for the next check
  const recordedDnpNames = [...existing.map((c) => c.dnpName), ...recordedNames.map(parseDnpNameFromContainerName)];
  if (recordedDnpNames.some(isBeingChanged)) return;

  logs.info(`Starting the containers stopped when the disk was full: ${recordedNames.join(", ")}`);

  // The ones that do not exist were removed by the user
  const existingNames = existing.map((c) => c.containerName);
  db.forgetDiskUsageStoppedContainers(recordedNames.filter((name) => !existingNames.includes(name)));

  const started: ContainerStatus[] = [];
  const failed: ContainerStatus[] = [];
  for (const [dnpName, pkgContainers] of Object.entries(groupBy(existing, (c) => c.dnpName))) {
    const composePath = getDockerComposePathSmart(dnpName);
    const startUnlessBeingChanged = async (): Promise<void> => {
      if (isBeingChanged(dnpName)) return;
      const result = await startPackageContainers(composePath, pkgContainers);
      started.push(...result.started);
      failed.push(...result.failed);
    };
    // An operation in progress may have found the package stopped, and leaves it as it found it. Wait for
    // the next check
    await withComposeLock(composePath, startUnlessBeingChanged, { waitIfBusy: false }).catch((e) =>
      logs.warn(`Not starting ${dnpName} on disk usage daemon`, e)
    );
  }

  eventBus.requestPackages.emit();
  if (started.length === 0 && failed.length === 0) return;

  await notifications
    .sendNotification({
      title: `Available disk space is again more than ${startAgainThreshold.id}`,
      dnpName: params.dappmanagerDnpName,
      body: [
        ...(started.length > 0
          ? [`The packages stopped when the disk was almost full were started again.`, formatDnpList(started)]
          : []),
        ...(failed.length > 0
          ? [
              `These packages could not be started completely. Please, start them from their page.`,
              formatDnpList(failed)
            ]
          : [])
      ].join("\n\n"),
      category: Category.hardware,
      priority: Priority.critical,
      status: Status.resolved,
      isBanner: true,
      isRemote: false,
      correlationId: CORRELATION_ID
    })
    .catch((e) => logs.error("Error sending disk usage notification", e));
}

function isBeingChanged(dnpName: string): boolean {
  return packageInstallInProgress(dnpName) || Object.values(Network).some(isStakerConfigChanging);
}

/**
 * Each container is removed from the record before it's started. If the dappmanager restarts in between it
 * stays stopped, which the user can solve. The other way around the container would look like started by the
 * user, or would be started again after the user has stopped it
 */
async function startPackageContainers(
  composePath: string,
  containers: ContainerStatus[]
): Promise<{ started: ContainerStatus[]; failed: ContainerStatus[] }> {
  // The user may have stopped it while others were starting
  const isRecorded = (c: ContainerStatus): boolean => c.containerName in db.diskUsageStoppedContainers.get();

  // An update has recreated the package, also the services that run once before the others, e.g. to migrate a
  // database. Docker compose starts the services that the given ones depend on, and not the rest
  if (containers.some((c) => c.state === "created")) {
    const toStart = containers.filter(isRecorded);
    if (toStart.length === 0) return { started: [], failed: [] };
    db.forgetDiskUsageStoppedContainers(toStart.map((c) => c.containerName));
    try {
      const services = toStart.map((c) => c.serviceName);
      await dockerComposeStart(composePath, services);
      return { started: toStart, failed: [] };
    } catch (e) {
      logs.error(`Error starting ${composePath} on disk usage daemon`, e);
      return { started: [], failed: toStart };
    }
  }

  // Not with docker compose, which would run again the services that run once, and start the ones that the
  // user had stopped if others depend on them
  const started: ContainerStatus[] = [];
  let failed: ContainerStatus[] = [];
  for (const container of containers) {
    if (!isRecorded(container)) continue;
    db.forgetDiskUsageStoppedContainers([container.containerName]);
    if (await startContainer(container.containerName)) started.push(container);
    else failed.push(container);
  }

  // A container that shares the pid or the network of another one can only start after it
  const retried = failed;
  failed = [];
  for (const container of retried) {
    if (await startContainer(container.containerName)) started.push(container);
    else failed.push(container);
  }
  return { started, failed };
}

async function startContainer(containerName: string): Promise<boolean> {
  try {
    await shell(`docker start ${containerName}`, { timeout: START_TIMEOUT });
    return true;
  } catch (e) {
    logs.error(`Error starting ${containerName} on disk usage daemon`, e);
    return false;
  }
}

function formatDnpList(containers: ContainerStatus[]): string {
  const dnpNames = [...new Set(containers.map((c) => c.dnpName))];
  return dnpNames.map((dnpName) => ` - ${prettyDnpName(dnpName)}`).join("\n");
}

/**
 * Disk usage daemon.
 * Prevents disk usage from getting full by stopping non-essential packages, and
 * starts them again once there is enough free space
 */
export function startDiskUsageDaemon(signal: AbortSignal): void {
  runAtMostEvery(monitorDiskUsage, params.CHECK_DISK_USAGE_DAEMON_INTERVAL, signal);
}
