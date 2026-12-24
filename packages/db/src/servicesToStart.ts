import { logs } from "@dappnode/logger";
import { params } from "@dappnode/params";
import { PendingStart, pendingStarts } from "./pendingStarts.js";

/** What `forgetServicesToStart` forgot of a package */
export interface ForgottenServices {
  dnpName: string;
  pendingStart: PendingStart | undefined;
  mark: number;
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

export function isForgottenSince(dnpName: string, mark: number): boolean {
  return (forgetMarks.get(dnpName) ?? 0) > mark;
}

/**
 * Leaves a package as it is: nothing that the dappmanager stopped before is started later. To be
 * called whenever the package must stay stopped. If it's already stopped, docker does not keep track of that
 *
 * If the package may still run, use `withForgottenServicesToStart`
 *
 * @returns what `undoForgetServicesToStart` needs, if the operation that needs it stopped fails
 */
export function forgetServicesToStart(dnpName: string): ForgottenServices {
  // First, the operations in progress must notice it even if the db can't be written
  forgetMarks.set(dnpName, ++lastForgetMark);
  const pendingStart = pendingStarts.get(dnpName);
  pendingStarts.remove(dnpName);
  return { dnpName, pendingStart, mark: lastForgetMark };
}

/**
 * @returns false if it does nothing, because the package was forgotten again: it has
 * been started, stopped or removed since
 */
export function undoForgetServicesToStart({ dnpName, pendingStart, mark }: ForgottenServices): boolean {
  if (isForgottenSince(dnpName, mark)) return false;
  // The operation that recorded it no longer starts the services
  if (pendingStart && !pendingStarts.get(dnpName)) {
    pendingStarts.set(dnpName, pendingStart);
    pendingStarts.setInterrupted(dnpName);
  }
  return true;
}

/**
 * Same as `forgetServicesToStart`, for a package that is stopped because the disk is full: the user has to
 * start it. A client change that does not end still goes back to the previous client, but does not start it
 */
export function forgetServicesOnFullDisk(dnpName: string): void {
  forgetMarks.set(dnpName, ++lastForgetMark);
  pendingStarts.removeServices(dnpName);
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

/**
 * Records the services that an operation has to start, see `pendingStarts`. Core and dappmanager are left
 * out: their updates have their own way to continue after a restart, see `restartDappmanagerPatch`
 *
 * @param forgetMark Taken before reading which services run
 * @returns false if nothing is recorded, also because the package must stay as it is since then, or because
 * of `pendingStarts.getLeftOver`
 */
export function recordPendingStart(
  dnpName: string,
  { services, reason }: Pick<PendingStart, "services" | "reason">,
  forgetMark: number
): boolean {
  if (dnpName === params.coreDnpName || dnpName === params.dappmanagerDnpName) return false;
  if (services.length === 0 || isForgottenSince(dnpName, forgetMark)) return false;
  if (!pendingStarts.getLeftOver(dnpName, reason)) return false;
  pendingStarts.set(dnpName, { services, reason });
  return true;
}
