import { packageInstallInProgress } from "@dappnode/installer";
import { Network } from "@dappnode/types";
import { prettyDnpName } from "@dappnode/utils";

/** After this time a change is considered stuck, see `isStakerConfigChangeRecent` */
const CHANGE_TIMEOUT = 30 * 60 * 1000; // 30 minutes
/**
 * After this time a change is ignored. Its `docker compose` commands have a time limit, but a request
 * to the docker API that is never answered would otherwise prevent any other change
 */
const CHANGE_MAX_DURATION = 24 * 60 * 60 * 1000; // 1 day

/** Change in progress of each network. Kept in memory: a change does not continue after a dappmanager restart */
const changes = new Map<Network, { startedAt: number }>();

/**
 * Flags that the staker configuration of a network is being changed. The
 * previous client is stopped before the new one is downloaded, and it is the
 * selected one until the new one is installed
 * @returns function to call when the change ends, also if it fails
 * @throws if there is another change of that network in progress: two at once would
 * each start their own client. To call before anything is changed
 */
export function flagStakerConfigChange(network: Network): () => void {
  if (isStakerConfigChanging(network))
    throw Error(
      `The staker configuration of ${network} is already being changed. Wait for it to end, it may be downloading a client. If it does not end, restart the dappmanager`
    );
  const change = { startedAt: Date.now() };
  changes.set(network, change);
  return () => {
    if (changes.get(network) === change) changes.delete(network);
  };
}

/** A change lasts as long as the download of the new clients, which has no time limit */
export function isStakerConfigChanging(network: Network): boolean {
  return isChangeNewerThan(network, CHANGE_MAX_DURATION);
}

/** Same as `isStakerConfigChanging`, but ignores the changes that may be stuck */
export function isStakerConfigChangeRecent(network: Network): boolean {
  return isChangeNewerThan(network, CHANGE_TIMEOUT);
}

function isChangeNewerThan(network: Network, maxAge: number): boolean {
  const change = changes.get(network);
  return change !== undefined && Date.now() - change.startedAt < maxAge;
}

/**
 * An update writes the settings that the package had at its beginning, so a client can't be selected or
 * replaced meanwhile
 * @throws if one of the packages is being installed or updated. To call before anything is changed
 */
export function assertNotBeingInstalled(dnpNames: (string | null | undefined)[]): void {
  for (const dnpName of dnpNames)
    if (dnpName && packageInstallInProgress(dnpName))
      throw Error(
        `${prettyDnpName(dnpName)} is being installed or updated. Try again once it ends. If it does not end, restart the dappmanager`
      );
}
