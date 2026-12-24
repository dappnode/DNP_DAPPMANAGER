import * as db from "@dappnode/db";
import { listPackages } from "@dappnode/dockerapi";
import { logs } from "@dappnode/logger";
import { notifications } from "@dappnode/notifications";
import { params } from "@dappnode/params";
import { Category, NotificationPayload, Priority, Status } from "@dappnode/types";
import { prettyDnpName } from "@dappnode/utils";

/**
 * Tells the user once about each backup or restore that a dappmanager restart interrupted, and
 * which packages it left stopped. To call after `resumePendingStarts`, which may start some of them.
 */
export async function notifyInterruptedBackups(): Promise<void> {
  try {
    const interrupted = Object.entries(db.backupsInProgress.getInterrupted());
    if (interrupted.length === 0) return;

    // Without the notifier the notification would be lost. It's sent in the next run
    const { isNotifierRunning } = await notifications.notificationsPackageStatus();
    if (!isNotifierRunning) return;

    const pkgs = await listPackages();
    for (const [id, backup] of interrupted) {
      const installed = pkgs.filter(({ dnpName }) => backup.dnpNames.includes(dnpName));
      const isRunning = ({ containers }: (typeof pkgs)[number]): boolean => containers.some((c) => c.running);
      const stopped = installed.filter((pkg) => !isRunning(pkg)).map(({ dnpName }) => dnpName);
      const running = installed.filter(isRunning).map(({ dnpName }) => dnpName);

      // First, to never send it twice
      db.backupsInProgress.remove(id);
      if (installed.length === 0) continue;
      const notification = formatInterruptedBackup(backup, { stopped, running });
      await notifications.sendNotification({ ...notification, correlationId: `core-backup-${id}` }).catch((e) => {
        logs.error(`Error sending the notification of an interrupted ${backup.type}`, e);
        db.backupsInProgress.set(id, backup);
      });
    }
  } catch (e) {
    logs.error("Error notifying the interrupted backups", e);
  }
}

export function formatInterruptedBackup(
  { type, isValidator }: Pick<db.BackupInProgress, "type" | "isValidator">,
  { stopped, running }: { stopped: string[]; running: string[] }
): Omit<NotificationPayload, "correlationId"> {
  const list = (dnpNames: string[]): string => dnpNames.map((dnpName) => ` - ${prettyDnpName(dnpName)}`).join("\n");
  const all = [...stopped, ...running];
  const isRestore = type === "restore";

  return {
    title: isRestore ? `Restore of ${all.map(prettyDnpName).join(", ")} interrupted` : "Full backup interrupted",
    dnpName: params.dappmanagerDnpName,
    body: [
      isRestore
        ? "Dappnode restarted before the restore finished. The data of the package may be restored only in part."
        : "Dappnode restarted before the full backup to move your validators finished.",
      ...(stopped.length > 0 ? [`Left stopped:\n${list(stopped)}`] : []),
      ...(running.length > 0 ? [`Running:\n${list(running)}`] : []),
      isRestore
        ? "Restore the backup again before you use the package."
        : "Create the backup again, or start the stopped packages from their page to keep using them on this Dappnode.",
      ...(!isRestore && all.some((dnpName) => dnpName.includes("web3signer"))
        ? ["First check that Web3Signer still has its validator keys: the backup removes them at the end."]
        : [])
    ].join("\n\n"),
    category: Category.system,
    // Validators that stay stopped do not attest
    priority: isValidator && stopped.length > 0 ? Priority.critical : Priority.high,
    status: Status.triggered,
    isBanner: true,
    isRemote: false
  };
}
