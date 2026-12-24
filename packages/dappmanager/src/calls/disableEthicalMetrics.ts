import * as db from "@dappnode/db";
import { dockerContainerStop, listPackageNoThrow } from "@dappnode/dockerapi";
import { ethicalMetricsDnpName, unregister } from "@dappnode/ethicalmetrics";
import { logs } from "@dappnode/logger";

/**
 * Disables ethical metrics if enabled:
 * - unregisters instance
 * - stops package
 */
export async function disableEthicalMetrics(): Promise<void> {
  // disable ethical metrics in db for installer daemon
  db.notifications.set({
    mail: null,
    tgChannelId: null,
    enabled: false
  });

  // Unregister instance
  await unregister().catch(() => {
    logs.error("Error unregistering ethical metrics instance");
  });

  // Stop package
  const ethicalMetricsPkg = await listPackageNoThrow({
    dnpName: ethicalMetricsDnpName
  });
  if (ethicalMetricsPkg) {
    await db.withForgottenServicesToStart(ethicalMetricsPkg.dnpName, async () => {
      for (const container of ethicalMetricsPkg.containers)
        if (container.running) await dockerContainerStop(container.containerName);
    });
  }
}
