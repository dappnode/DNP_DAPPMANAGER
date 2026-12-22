import fs from "fs";
import path from "path";
import { params } from "@dappnode/params";
import { FullBackupRestoreMode, FullBackupRestorePackagePlan, FullBackupRestoreStatus } from "@dappnode/types";

/**
 * State of the restore job. Apart from restore.ts, which imports create.ts,
 * so that create.ts can check it without an import cycle
 */

export interface RestoreJob extends FullBackupRestoreStatus {
  status: "running" | "done" | "failed";
  mode: FullBackupRestoreMode;
  /**
   * What each package step does, decided when the restore started. The steps
   * never plan again from the node's state: after a restart mid-step the
   * package is already installed, stopped and still without its data
   */
  packagePlans: FullBackupRestorePackagePlan[];
  /** Auto-update settings before the restore paused them */
  previousAutoUpdateSettings: unknown;
  /**
   * Services of each package that ran on this node when the restore started.
   * A step that runs again after a restart has stopped them itself.
   * Absent in jobs started before it was recorded
   */
  runningHere?: Record<string, string[]>;
}

export function getRestoreDir(): string {
  return path.join(params.DNCORE_DIR, "full-backup-restore");
}

export const jobPath = (): string => path.join(getRestoreDir(), "job.json");

export const restoreState: {
  runningJob: Promise<void> | null;
  /** startRestore is extracting a backup and has not registered its job yet */
  starting: boolean;
} = { runningJob: null, starting: false };

export function readJob(): RestoreJob | null {
  try {
    return JSON.parse(fs.readFileSync(jobPath(), "utf8"));
  } catch {
    return null;
  }
}

export function isRestoreRunning(): boolean {
  return restoreState.runningJob !== null || restoreState.starting || readJob()?.status === "running";
}
