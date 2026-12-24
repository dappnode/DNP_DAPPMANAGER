import { dbCache } from "./dbFactory.js";
import { stripDots } from "./dbUtils.js";
import { PackageNotificationDb, PackageNotification } from "@dappnode/types";

const NOTIFICATION = "notification";
const NOTIFICATION_LAST_EMITTED_VERSION = "notification-last-emitted-version";
const STAKING_CLIENTS_DOWN_ALERTED = "staking-clients-down-alerted";

export const notification = dbCache.indexedByKey<PackageNotificationDb, string>({
  rootKey: NOTIFICATION,
  // The `update-available-${dnpName}-${newVersion}` included dots,
  // so for backwards compatibility they must be stripped
  getKey: (id) => stripDots(id),
  validate: (id, notification) => typeof id === "string" && typeof notification === "object"
});

export function notificationPush(id: string, n: PackageNotification): void {
  notification.set(id, { ...n, timestamp: Date.now(), viewed: false });
}

/**
 * Register the last emitted version for a dnpName
 * Only emit notifications for versions above this one
 */
export const notificationLastEmitVersion = dbCache.indexedByKey<string, string>({
  rootKey: NOTIFICATION_LAST_EMITTED_VERSION,
  getKey: (dnpName) => stripDots(dnpName),
  validate: (dnpName, lastEmittedVersion) => Boolean(dnpName) && typeof lastEmittedVersion === "string"
});

/**
 * dnpNames of the staking clients the user was told are down, and not yet that
 * they are back. Stored so a dappmanager restart does not repeat the alert
 */
export const stakingClientsDownAlerted = dbCache.staticKey<string[]>(STAKING_CLIENTS_DOWN_ALERTED, []);
