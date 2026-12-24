import * as db from "@dappnode/db";
import { dockerComposeUpPackage, getContainersStatus } from "@dappnode/dockerapi";
import { ComposeEditor } from "@dappnode/dockercompose";
import { logs } from "@dappnode/logger";
import { ContainersStatus } from "@dappnode/types";
import { getDockerComposePathSmart } from "@dappnode/utils";
import { isEqual } from "lodash-es";

/**
 * Starts the services of a package that the dappmanager stopped, creating their
 * containers if necessary. The other services of the package are left as they are.
 */
export async function startPendingServices(dnpName: string): Promise<void> {
  const pendingStart = db.pendingStarts.get(dnpName);
  if (!pendingStart) return;

  const { services } = pendingStart;
  // The user may stop the package meanwhile, or another operation may start
  const isUnchanged = (): boolean => isEqual(db.pendingStarts.get(dnpName), pendingStart);
  const composePath = getDockerComposePathSmart(dnpName);

  await dockerComposeUpPackage({
    composeArgs: { dnpName, composePath },
    upAll: false,
    containersStatus: async () => {
      const currentStatus = await getContainersStatus({ dnpName });
      const servicesToStart = isUnchanged() ? services : [];
      const status: ContainersStatus = {};
      for (const serviceName of Object.keys(ComposeEditor.readFrom(composePath).services)) {
        const { targetStatus = "stopped", dockerTimeout } = currentStatus[serviceName] ?? {};
        status[serviceName] = {
          targetStatus: servicesToStart.includes(serviceName) ? "running" : targetStatus,
          dockerTimeout
        };
      }
      return status;
    },
    dockerComposeUpOptions: {}
  });
  if (!isUnchanged()) return;
  db.pendingStarts.remove(dnpName);
  if (services.length > 0) logs.info(`Started ${services.join(", ")} of ${dnpName} again (${pendingStart.reason})`);
}
