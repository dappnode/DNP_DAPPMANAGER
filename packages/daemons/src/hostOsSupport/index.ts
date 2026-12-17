import { logs } from "@dappnode/logger";
import { runAtMostEvery } from "@dappnode/utils";
import { notifications } from "@dappnode/notifications";
import { Category, HostOsSupport, Notification, NotificationPayload, Priority, Status } from "@dappnode/types";
import { getHostInfoMemoized, getHostOsSupport } from "@dappnode/hostscriptsservices";
import { params } from "@dappnode/params";
import { getLatestNotificationByCorrelationId } from "../hostReboot/index.js";

const CHECK_INTERVAL = 6 * 60 * 60 * 1000; // 6 hours
// The UI shows banners for one month, so the warning is sent again once the last one is older
const REMINDER_INTERVAL_SECONDS = 30 * 24 * 60 * 60; // 30 days
export const HOST_OS_END_OF_LIFE_CORRELATION_ID = "core-host-os-end-of-life";

export type HostOsNotificationAction = "trigger" | "resolve" | "none";

/**
 * Decides what to notify from the current OS support and the latest warning sent
 * within the reminder interval, if any.
 */
export function getHostOsNotificationAction(
  support: HostOsSupport,
  latestNotification: Notification | undefined
): HostOsNotificationAction {
  const isWarningActive = latestNotification?.status === Status.triggered;
  if (support.status === "end-of-life") return isWarningActive ? "none" : "trigger";
  // Supported or unknown release: the warning about the previous release no longer applies
  return isWarningActive ? "resolve" : "none";
}

function formatMonthYear(date: string): string {
  return new Date(`${date}T00:00:00.000Z`).toLocaleDateString("en-US", {
    month: "long",
    year: "numeric",
    timeZone: "UTC"
  });
}

export function getEndOfLifeNotification(support: HostOsSupport): NotificationPayload {
  const release = support.releaseName ?? `${support.os} ${support.versionCodename}`;
  const since = support.endOfLifeDate ? ` in ${formatMonthYear(support.endOfLifeDate)}` : "";
  return {
    title: `${release} no longer receives security updates`,
    dnpName: params.dappmanagerDnpName,
    body: `This Dappnode runs **${release}**, which stopped receiving security updates${since}. Its Linux kernel (${support.kernel}) and system packages no longer get fixes for new vulnerabilities, which puts this Dappnode and any validator keys on it at risk.\n\nTo stay protected, upgrade the operating system to a supported release or reinstall Dappnode from the latest ISO. Create a full backup in System > Backup first: it can be restored on the new install.`,
    callToAction: {
      title: "View details",
      url: "http://my.dappnode/system/host"
    },
    category: Category.system,
    priority: Priority.critical,
    status: Status.triggered,
    isBanner: true,
    isRemote: false,
    correlationId: HOST_OS_END_OF_LIFE_CORRELATION_ID
  };
}

export function getResolvedNotification(support: HostOsSupport): NotificationPayload {
  const body =
    support.status === "supported" && support.releaseName && support.endOfLifeDate
      ? `This Dappnode now runs **${support.releaseName}**, which receives security updates until ${formatMonthYear(support.endOfLifeDate)}.`
      : `This Dappnode no longer runs the end-of-life release. Dappnode cannot tell whether the current one (${support.os} ${support.versionCodename}) receives security updates.`;
  return {
    title: "Host operating system changed",
    dnpName: params.dappmanagerDnpName,
    body,
    category: Category.system,
    priority: Priority.low,
    status: Status.resolved,
    isBanner: true,
    isRemote: false,
    correlationId: HOST_OS_END_OF_LIFE_CORRELATION_ID
  };
}

/**
 * Warns when the host OS release no longer receives security updates.
 * Sends a resolve notification once the host runs another release.
 */
async function monitorHostOsSupport(): Promise<void> {
  try {
    // Without the notifier there is nowhere to read or send the warning
    const { isNotifierRunning } = await notifications.notificationsPackageStatus();
    if (!isNotifierRunning) return;

    const support = getHostOsSupport(await getHostInfoMemoized());
    const timestamp = Math.floor(Date.now() / 1000) - REMINDER_INTERVAL_SECONDS;
    const latestNotification = getLatestNotificationByCorrelationId(
      await notifications.getBannerNotifications(timestamp),
      HOST_OS_END_OF_LIFE_CORRELATION_ID
    );

    const action = getHostOsNotificationAction(support, latestNotification);
    if (action === "trigger") {
      logs.warn(`Host OS ${support.os} ${support.versionCodename} no longer receives security updates`);
      await notifications.sendNotification(getEndOfLifeNotification(support));
    } else if (action === "resolve") {
      logs.info(`Host OS is now ${support.os} ${support.versionCodename}, resolving the end-of-life warning`);
      await notifications.sendNotification(getResolvedNotification(support));
    }
  } catch (e) {
    logs.error("Error monitoring host OS support", e);
  }
}

/**
 * Host OS support daemon.
 * Periodically checks if the host OS release still receives security updates.
 */
export function startHostOsSupportDaemon(signal: AbortSignal): void {
  runAtMostEvery(monitorHostOsSupport, CHECK_INTERVAL, signal);
}
