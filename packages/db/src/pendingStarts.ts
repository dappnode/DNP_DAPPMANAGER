import crypto from "crypto";
import { dbMain } from "./dbFactory.js";

const PENDING_STARTS = "pending-starts";

/** Services of a package that the dappmanager stopped, and must start again */
export interface PendingStart {
  services: string[];
  /** Operation that stopped them */
  reason: "switch";
  /** The staking client that replaces this one */
  newClient: string;
  /** Run of the dappmanager that stopped them. Null if the operation ended without starting them */
  runId: string | null;
}

/** Changes every time the dappmanager starts */
const currentRunId = crypto.randomUUID();

const pendingStartsDb = dbMain.indexedByKey<PendingStart, string>({
  rootKey: PENDING_STARTS,
  getKey: (dnpName) => dnpName
});

/**
 * What the dappmanager itself stopped and still has to start, by dnpName. It's
 * set before stopping the services and removed once they have been started, so
 * neither an error nor a dappmanager restart in between leaves them stopped.
 *
 * A package that is stopped for any other reason must not be here: it must
 * stay stopped, see `forgetServicesToStart`
 */
export const pendingStarts = {
  get: pendingStartsDb.get,

  set: (dnpName: string, pendingStart: Omit<PendingStart, "runId">): void =>
    pendingStartsDb.set(dnpName, { ...pendingStart, runId: currentRunId }),

  remove: (dnpName: string): void => {
    if (pendingStartsDb.get(dnpName)) pendingStartsDb.remove(dnpName);
  },

  /** The services are not started later, but a change that has to stop the new client still does */
  removeServices: (dnpName: string): void => {
    const pendingStart = pendingStartsDb.get(dnpName);
    if (pendingStart) pendingStartsDb.set(dnpName, { ...pendingStart, services: [] });
  },

  /** To call when an operation ends: if it could not start the services, they are left for the next time */
  setInterrupted: (dnpName: string): void => {
    const pendingStart = pendingStartsDb.get(dnpName);
    if (pendingStart) pendingStartsDb.set(dnpName, { ...pendingStart, runId: null });
  },

  /** Those of operations that failed, or that a dappmanager restart interrupted */
  getInterrupted: (): { [dnpName: string]: PendingStart } =>
    Object.fromEntries(Object.entries(pendingStartsDb.getAll()).filter(([, { runId }]) => runId !== currentRunId))
};
