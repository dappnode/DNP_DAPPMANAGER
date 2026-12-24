import * as db from "@dappnode/db";
import { eventBus } from "@dappnode/eventbus";
import { logs } from "@dappnode/logger";
import { Consensus, Execution } from "@dappnode/stakers";
import { Network } from "@dappnode/types";

/**
 * Starts again what the dappmanager stopped for an operation that did not end:
 * the selected client, if it was being replaced. What can't be started stays
 * recorded for the next time.
 */
export async function resumePendingStarts(execution: Execution, consensus: Consensus): Promise<void> {
  const dnpNames = Object.keys(db.pendingStarts.getInterrupted());
  if (dnpNames.length === 0) return;

  for (const network of Object.values(Network))
    for (const component of [execution, consensus])
      await component
        .undoInterruptedSwitch(network)
        .catch((e) => logs.error(`Error undoing the interrupted client switch of ${network}`, e));

  const selectedClients = Object.values(Network).flatMap((network) => [
    execution.DbHandlers[network].get(),
    consensus.DbHandlers[network].get()
  ]);
  for (const [dnpName, { newClient }] of Object.entries(db.pendingStarts.getInterrupted())) {
    // If it's still the selected client it could not go back to it, and is left for the next time
    if (selectedClients.includes(dnpName)) continue;
    logs.info(`${dnpName} was replaced by ${newClient}, not starting it`);
    db.forgetServicesToStart(dnpName);
  }

  eventBus.requestPackages.emit();
}
