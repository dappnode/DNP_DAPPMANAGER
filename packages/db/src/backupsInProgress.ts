import crypto from "crypto";
import { logs } from "@dappnode/logger";
import { dbMain } from "./dbFactory.js";
import { currentRunId } from "./runId.js";

const BACKUPS_IN_PROGRESS = "backups-in-progress";

/** Operation that leaves packages stopped if the dappmanager restarts before its end */
export interface BackupInProgress {
  /** Full backup to move the validators to another machine, or restore of the backup of one package */
  type: "moving-backup" | "restore";
  dnpNames: string[];
  /** Whether they run validators */
  isValidator: boolean;
  /** Run of the dappmanager that started it */
  runId: string;
}

const backupsInProgressDb = dbMain.indexedByKey<BackupInProgress, string>({
  rootKey: BACKUPS_IN_PROGRESS,
  getKey: (id) => id
});

/** Only to tell the user about the ones that did not end. None of them is continued */
export const backupsInProgress = {
  /**
   * Never throws, it must not prevent the operation
   * @returns function to call when the operation ends, also if it fails
   */
  add: (operation: Omit<BackupInProgress, "runId">): (() => void) => {
    const id = crypto.randomUUID();
    const tryTo = (write: () => void): void => {
      try {
        write();
      } catch (e) {
        logs.error(`Error recording the ${operation.type} of ${operation.dnpNames.join(", ")}`, e);
      }
    };
    tryTo(() => backupsInProgressDb.set(id, { ...operation, runId: currentRunId }));
    return () => tryTo(() => backupsInProgressDb.remove(id));
  },

  set: backupsInProgressDb.set,

  remove: backupsInProgressDb.remove,

  /** Those that a dappmanager restart interrupted, by id */
  getInterrupted: (): { [id: string]: BackupInProgress } =>
    Object.fromEntries(Object.entries(backupsInProgressDb.getAll()).filter(([, { runId }]) => runId !== currentRunId))
};
