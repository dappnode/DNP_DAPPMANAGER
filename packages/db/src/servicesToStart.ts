import { logs } from "@dappnode/logger";
import { dbMain } from "./dbFactory.js";

const DISK_USAGE_STOPPED_CONTAINERS = "disk-usage-stopped-containers";

/**
 * Containers stopped because the disk was almost full, which have to be started
 * again once there is space: unix ms of the stop by container name. Not in the
 * cache, which the user may clear to free up space
 */
export const diskUsageStoppedContainers = dbMain.staticKey<Record<string, number>>(DISK_USAGE_STOPPED_CONTAINERS, {});

export function forgetDiskUsageStoppedContainers(containerNames: string[]): void {
  const stopped = Object.entries(diskUsageStoppedContainers.get());
  const remaining = stopped.filter(([containerName]) => !containerNames.includes(containerName));
  if (remaining.length < stopped.length) diskUsageStoppedContainers.set(Object.fromEntries(remaining));
}

/** What `forgetServicesToStart` forgot of a package */
export interface ForgottenServices {
  dnpName: string;
  stoppedContainers: Record<string, number>;
  mark: number;
  /** The one the package had before */
  previousMark: number | undefined;
}

/**
 * Order in which the packages were last forgotten, by dnpName. In memory: the
 * operations that must notice it end with the dappmanager
 */
const forgetMarks = new Map<string, number>();
let lastForgetMark = 0;

/**
 * To take before reading which services of a package run, if they are recorded or
 * started some time after that. By then the package may have to stay stopped, see
 * `isForgottenSince`: what was read is outdated
 */
export function getForgetMark(): number {
  return lastForgetMark;
}

/** @param name dnpName, or name of a container of the package */
export function isForgottenSince(name: string, mark: number): boolean {
  return [...forgetMarks].some(([dnpName, forgetMark]) => forgetMark > mark && isOfPackage(name, dnpName));
}

/**
 * Leaves a package as it is: nothing that the dappmanager stopped before is started later. To be
 * called whenever the package must stay stopped. If it's already stopped, docker does not keep track of that
 *
 * If the package may still run, use `withForgottenServicesToStart`
 *
 * @param forgottenBefore By the same operation, to undo both at once
 * @returns what `undoForgetServicesToStart` needs, if the operation that needs it stopped fails
 */
export function forgetServicesToStart(dnpName: string, forgottenBefore?: ForgottenServices): ForgottenServices {
  const previous = forgottenBefore && !isForgottenSince(dnpName, forgottenBefore.mark) ? forgottenBefore : undefined;
  const previousMark = previous ? previous.previousMark : forgetMarks.get(dnpName);
  // First, the operations in progress must notice it even if the db can't be written
  forgetMarks.set(dnpName, ++lastForgetMark);

  const stoppedContainers = Object.fromEntries(
    Object.entries(diskUsageStoppedContainers.get()).filter(([name]) => isOfPackage(name, dnpName))
  );
  forgetDiskUsageStoppedContainers(Object.keys(stoppedContainers));

  return {
    dnpName,
    stoppedContainers: { ...previous?.stoppedContainers, ...stoppedContainers },
    mark: lastForgetMark,
    previousMark
  };
}

/**
 * @returns false if it does nothing, because the package was forgotten again: it has
 * been started, stopped or removed since
 */
export function undoForgetServicesToStart({
  dnpName,
  stoppedContainers,
  mark,
  previousMark
}: ForgottenServices): boolean {
  if (isForgottenSince(dnpName, mark)) return false;
  // For the operations that began before, e.g. the disk usage daemon still stopping its containers
  if (previousMark === undefined) forgetMarks.delete(dnpName);
  else forgetMarks.set(dnpName, previousMark);
  if (Object.keys(stoppedContainers).length > 0)
    diskUsageStoppedContainers.set({ ...diskUsageStoppedContainers.get(), ...stoppedContainers });
  return true;
}

/**
 * Runs `startOrStop`, which starts or stops containers of a package because the user wants it. Forgets
 * its services to start before and after: while a stop lasts, others may read that the containers run
 */
export async function withForgottenServicesToStart<T>(dnpName: string, startOrStop: () => Promise<T>): Promise<T> {
  try {
    forgetServicesToStart(dnpName);
  } catch (e) {
    // The disk may be completely full. It's tried again below
    logs.error(`Error forgetting the services to start of ${dnpName}`, e);
  }
  try {
    return await startOrStop();
  } finally {
    forgetServicesToStart(dnpName);
  }
}

function isOfPackage(name: string, dnpName: string): boolean {
  const shortName = name.replace(/^DAppNode(Package|Core)-/, "");
  return shortName === dnpName || shortName.endsWith(`.${dnpName}`);
}
