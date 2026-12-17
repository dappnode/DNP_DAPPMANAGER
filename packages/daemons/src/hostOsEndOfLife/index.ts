import { logs } from "@dappnode/logger";
import { runAtMostEvery } from "@dappnode/utils";
import { notifications } from "@dappnode/notifications";
import { Category, HostOsEndOfLife, NotificationPayload, Priority, Status } from "@dappnode/types";
import { getHostInfoMemoized, getHostOsEndOfLife } from "@dappnode/hostscriptsservices";
import { params } from "@dappnode/params";
import { getLatestNotificationByCorrelationId } from "../hostReboot/index.js";

const CHECK_INTERVAL = 6 * 60 * 60 * 1000; // 6 hours
// The UI shows banners for one month, so the warning is sent again once the last one is older
const REMINDER_INTERVAL_SECONDS = 30 * 24 * 60 * 60; // 30 days
const CORRELATION_ID = "core-host-os-end-of-life";

export function getEndOfLifeNotification({
  releaseName,
  endOfLifeMonth,
  kernel
}: HostOsEndOfLife): NotificationPayload {
  return {
    title: `${releaseName} no longer receives security updates`,
    dnpName: params.dappmanagerDnpName,
    body: `This Dappnode runs **${releaseName}**, which stopped receiving security updates in ${endOfLifeMonth}. Its Linux kernel (${kernel}) and system packages no longer get fixes for new vulnerabilities, which puts this Dappnode and any validator keys on it at risk.\n\nTo stay protected, upgrade the operating system to a supported release or reinstall Dappnode from the latest ISO. Create a full backup in System > Backup first: it can be restored on the new install.`,
    callToAction: {
      title: "View details",
      url: "http://my.dappnode/system/host"
    },
    category: Category.system,
    priority: Priority.critical,
    status: Status.triggered,
    isBanner: true,
    isRemote: false,
    correlationId: CORRELATION_ID
  };
}

export function getResolvedNotification(): NotificationPayload {
  return {
    title: "Host operating system changed",
    dnpName: params.dappmanagerDnpName,
    body: "This Dappnode no longer runs an end-of-life operating system release.",
    category: Category.system,
    priority: Priority.low,
    status: Status.resolved,
    isBanner: true,
    isRemote: false,
    correlationId: CORRELATION_ID
  };
}

/**
 * Decides what to send from whether the host OS is end of life and whether
 * a warning sent within the reminder interval is still active.
 */
export function getNotificationToSend(
  endOfLife: HostOsEndOfLife | null,
  isWarningActive: boolean
): NotificationPayload | null {
  if (endOfLife && !isWarningActive) return getEndOfLifeNotification(endOfLife);
  if (!endOfLife && isWarningActive) return getResolvedNotification();
  return null;
}

/**
 * Warns while the host OS release no longer receives security updates.
 * Resolves the warning once the host runs another release.
 */
async function monitorHostOsEndOfLife(): Promise<void> {
  try {
    // Without the notifier there is nowhere to read or send the warning
    const { isNotifierRunning } = await notifications.notificationsPackageStatus();
    if (!isNotifierRunning) return;

    const endOfLife = getHostOsEndOfLife(await getHostInfoMemoized());
    const timestamp = Math.floor(Date.now() / 1000) - REMINDER_INTERVAL_SECONDS;
    const latestWarning = getLatestNotificationByCorrelationId(
      await notifications.getBannerNotifications(timestamp),
      CORRELATION_ID
    );

    const notification = getNotificationToSend(endOfLife, latestWarning?.status === Status.triggered);
    if (notification) {
      logs.info(`Sending host OS end-of-life notification: ${notification.title}`);
      await notifications.sendNotification(notification);
    }
  } catch (e) {
    logs.error("Error monitoring host OS end of life", e);
  }
}

/**
 * Host OS end-of-life daemon.
 * Periodically checks if the host OS release still receives security updates.
 */
export function startHostOsEndOfLifeDaemon(signal: AbortSignal): void {
  runAtMostEvery(monitorHostOsEndOfLife, CHECK_INTERVAL, signal);
}
