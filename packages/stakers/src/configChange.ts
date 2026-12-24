import { Network } from "@dappnode/types";

/** After this time a change is considered stuck, see `isStakerConfigChangeRecent` */
const CHANGE_TIMEOUT = 30 * 60 * 1000; // 30 minutes

/** Kept in memory: a change does not continue after a dappmanager restart */
const changes = new Set<{ network: Network; startedAt: number }>();

/**
 * Flags that the staker configuration of a network is being changed. The
 * previous client is stopped before the new one is downloaded, and it is the
 * selected one until the new one is installed
 * @returns function to call when the change ends, also if it fails
 */
export function flagStakerConfigChange(network: Network): () => void {
  const change = { network, startedAt: Date.now() };
  changes.add(change);
  return () => {
    changes.delete(change);
  };
}

/** Has no time limit: a change lasts as long as the download of the new clients */
export function isStakerConfigChanging(network: Network): boolean {
  return [...changes].some((change) => change.network === network);
}

/** Same as `isStakerConfigChanging`, but ignores the changes that may be stuck */
export function isStakerConfigChangeRecent(network: Network): boolean {
  return [...changes].some((change) => change.network === network && Date.now() - change.startedAt < CHANGE_TIMEOUT);
}
