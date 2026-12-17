import memoize from "memoizee";
import { runService } from "../runService.js";

/**
 * Upgrades the host to the next Debian release by executing the os_upgrade.sh script
 * - It runs as a host service because the upgrade restarts docker, which would kill
 * a script started from a container
 * - It takes many minutes and ends rebooting the host, so the service is started
 * without waiting for it: follow it with osUpgradeStatus
 */
export const osUpgradeService = memoize(
  async function (): Promise<string> {
    // shellHost needs "--" before the first flag
    return await runService("os-upgrade.service", false, "-- --no-block");
  },
  // Prevent running this service more than once
  { promise: true, maxAge: 2000 }
);
