import fs from "fs";
import * as db from "@dappnode/db";
import { eventBus } from "@dappnode/eventbus";
import { packageInstallInProgress, startPendingServices } from "@dappnode/installer";
import { logs } from "@dappnode/logger";
import { Consensus, Execution, isStakerConfigChanging } from "@dappnode/stakers";
import { notifications } from "@dappnode/notifications";
import { params } from "@dappnode/params";
import { Category, Network, Priority, Status } from "@dappnode/types";
import { getDockerComposePathSmart, prettyDnpName } from "@dappnode/utils";

/** Times in a row that each package could not be started, by dnpName. After the second one the user is notified */
const failedStarts = new Map<string, number>();

/**
 * Starts again what the dappmanager stopped for an operation that did not end:
 * a client that was being replaced, or a package that was being updated or
 * backed up. What can't be started stays recorded for the next time.
 */
export async function resumePendingStarts(execution: Execution, consensus: Consensus): Promise<void> {
  const dnpNames = Object.keys(db.pendingStarts.getInterrupted());
  for (const dnpName of failedStarts.keys()) if (!dnpNames.includes(dnpName)) failedStarts.delete(dnpName);
  if (dnpNames.length === 0) return;

  // First, to not start the client that was replacing the selected one
  for (const network of Object.values(Network))
    for (const component of [execution, consensus])
      await component
        .undoInterruptedSwitch(network)
        .catch((e) => logs.error(`Error undoing the interrupted client switch of ${network}`, e));

  const selectedClients = Object.values(Network).flatMap((network) => [
    execution.DbHandlers[network].get(),
    consensus.DbHandlers[network].get()
  ]);
  const interrupted = Object.entries(db.pendingStarts.getInterrupted());
  const newClients = interrupted.map(([, { newClient }]) => newClient);
  for (const [dnpName, { reason, newClient }] of interrupted) {
    try {
      if (reason === "switch") {
        // If it's still the selected client it could not go back to it, and is left for the next time
        if (selectedClients.includes(dnpName)) continue;
        logs.info(`${dnpName} was replaced by ${newClient}, not starting it`);
        db.forgetServicesToStart(dnpName);
      } else if (!newClients.includes(dnpName) && !isBeingChanged(dnpName)) {
        if (!fs.existsSync(getDockerComposePathSmart(dnpName))) {
          logs.info(`${dnpName} is no longer installed, not starting it`);
          db.forgetServicesToStart(dnpName);
          continue;
        }
        if ((await execution.isUnselectedClient(dnpName)) || (await consensus.isUnselectedClient(dnpName))) {
          logs.info(`${dnpName} was not selected in the end, not starting it`);
          db.forgetServicesToStart(dnpName);
          continue;
        }
        await startPendingServices(dnpName);
        failedStarts.delete(dnpName);
      }
    } catch (e) {
      logs.error(`Error starting ${dnpName} after an interrupted ${reason}`, e);
      failedStarts.set(dnpName, (failedStarts.get(dnpName) ?? 0) + 1);
      if (failedStarts.get(dnpName) === 2) await notifyNotStarted(dnpName, e);
    }
  }

  eventBus.requestPackages.emit();
}

async function notifyNotStarted(dnpName: string, error: Error): Promise<void> {
  await notifications
    .sendNotification({
      title: `${prettyDnpName(dnpName)} could not be started`,
      dnpName: params.dappmanagerDnpName,
      body: `Dappnode stopped ${prettyDnpName(dnpName)} for an update, a backup or a change of its settings, and can't start it again. It keeps trying. Please, check the package.\n\n${error.message}`,
      category: Category.system,
      priority: Priority.high,
      status: Status.triggered,
      isBanner: true,
      isRemote: false,
      correlationId: `core-pending-start-${dnpName}`
    })
    .catch((e) => logs.error(`Error sending the notification of ${dnpName}`, e));
}

/** An update in progress starts the package itself, and a client change may be about to stop it */
function isBeingChanged(dnpName: string): boolean {
  return packageInstallInProgress(dnpName) || Object.values(Network).some(isStakerConfigChanging);
}
