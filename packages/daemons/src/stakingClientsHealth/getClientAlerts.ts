import { ContainerState, Network } from "@dappnode/types";

const MINUTE = 60 * 1000;
/** Time a service must be down before alerting. Longer than recreating a package takes */
export const DOWN_DELAY = 5 * MINUTE;
/** A client is in a restart loop if docker restarted it in this many checks within the window */
export const LOOP_RESTARTS = 3;
export const LOOP_WINDOW = 10 * MINUTE;
/** Time a client must run without restarts before it counts as back. Longer than the pause between restarts of a loop */
export const RECOVERY_DELAY = 5 * MINUTE;

export interface SelectedClient {
  network: Network;
  role: "execution" | "consensus" | "signer";
  dnpName: string;
}

export interface ClientContainer {
  containerId: string;
  serviceName: string;
  state: ContainerState;
  /** Times docker restarted the container by its restart policy. Undefined if unknown */
  restartCount?: number;
}

/** What earlier checks saw. Kept in memory: a dappmanager restart starts the delays again */
export interface ClientHistory {
  notRunningSince?: number;
  runningSince?: number;
  restartedAt: number[];
  restartCounts: Record<string, number>;
}

export type ClientAlert =
  | { type: "triggered"; client: SelectedClient; reason: "stopped" | "restarting"; services: string[] }
  | { type: "resolved"; client: SelectedClient }
  /** The alert no longer applies: the client was deselected or removed */
  | { type: "dismissed"; dnpName: string };

/**
 * Services whose container is not expected to be running:
 * - flyway migrates the signer database and exits
 * - tracker does not sign, and exits until the beacon node answers
 * - Sepolia validators are permissioned, so the validator service may exit on start
 */
function isServiceMonitored({ network, role }: SelectedClient, serviceName: string): boolean {
  if (role === "signer") return !["flyway", "tracker"].includes(serviceName);
  if (role === "consensus" && network === Network.Sepolia) return serviceName !== "validator";
  return true;
}

/**
 * Decides which alerts to send about the clients selected for staking
 *
 * @param selected Selected clients, installed or not
 * @param containersByDnp Containers of the installed selected clients
 * @param paused dnpNames in the middle of an operation that stops containers on
 * purpose. Nothing is decided about them, and their delays start again afterwards
 * @param alerted dnpNames whose last alert sent was "triggered"
 */
export function getClientAlerts({
  now,
  selected,
  containersByDnp,
  paused,
  alerted,
  history
}: {
  now: number;
  selected: SelectedClient[];
  containersByDnp: Record<string, ClientContainer[]>;
  paused: string[];
  alerted: string[];
  history: Record<string, ClientHistory>;
}): { alerts: ClientAlert[]; history: Record<string, ClientHistory> } {
  const alerts: ClientAlert[] = [];
  const nextHistory: Record<string, ClientHistory> = {};

  for (const client of selected) {
    const { dnpName } = client;
    const containers = (containersByDnp[dnpName] || []).filter((c) => isServiceMonitored(client, c.serviceName));
    if (paused.includes(dnpName) || containers.length === 0) continue;

    const prev: ClientHistory = history[dnpName] || { restartedAt: [], restartCounts: {} };

    // While docker compose recreates a container, the old one and its replacement exist at the same time
    const services = [...new Set(containers.map((c) => c.serviceName))];
    const stoppedServices = services.filter(
      (serviceName) => !containers.some((c) => c.serviceName === serviceName && c.state === "running")
    );

    // A container that was created or started by hand has its own count, and does not count as restarted
    const restartedServices = containers
      .filter((c) => c.restartCount !== undefined && c.restartCount > (prev.restartCounts[c.containerId] ?? Infinity))
      .map((c) => c.serviceName);

    const restartedAt = [...prev.restartedAt, ...(restartedServices.length > 0 ? [now] : [])].filter(
      (timestamp) => now - timestamp <= LOOP_WINDOW
    );
    const isRunning = stoppedServices.length === 0 && restartedServices.length === 0;
    const notRunningSince = stoppedServices.length > 0 ? (prev.notRunningSince ?? now) : undefined;
    const runningSince = isRunning ? (prev.runningSince ?? now) : undefined;

    nextHistory[dnpName] = {
      notRunningSince,
      runningSince,
      restartedAt,
      restartCounts: Object.fromEntries(
        containers.flatMap(({ containerId, restartCount }) => {
          const count = restartCount ?? prev.restartCounts[containerId];
          return count === undefined ? [] : [[containerId, count]];
        })
      )
    };

    if (alerted.includes(dnpName)) {
      if (runningSince !== undefined && now - runningSince >= RECOVERY_DELAY) alerts.push({ type: "resolved", client });
      continue;
    }

    const isStopped = notRunningSince !== undefined && now - notRunningSince >= DOWN_DELAY;
    // A client that exits right after each start is seen down one check before its first restart is counted
    const isRestarting =
      !isRunning && restartedAt.length >= LOOP_RESTARTS && (isStopped || now - restartedAt[0] >= DOWN_DELAY);
    if (isRestarting)
      alerts.push({
        type: "triggered",
        client,
        reason: "restarting",
        services: [...new Set([...restartedServices, ...stoppedServices])]
      });
    else if (isStopped) alerts.push({ type: "triggered", client, reason: "stopped", services: stoppedServices });
  }

  for (const dnpName of alerted) {
    const isMonitored = selected.some((client) => client.dnpName === dnpName) && containersByDnp[dnpName];
    if (!isMonitored && !paused.includes(dnpName)) alerts.push({ type: "dismissed", dnpName });
  }

  return { alerts, history: nextHistory };
}
