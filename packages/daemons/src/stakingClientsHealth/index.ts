import * as db from "@dappnode/db";
import { dockerContainerInspect, listPackages } from "@dappnode/dockerapi";
import { packageIsInstalling } from "@dappnode/installer";
import { logs } from "@dappnode/logger";
import { notifications } from "@dappnode/notifications";
import { params } from "@dappnode/params";
import { Consensus, Execution, Signer, isStakerConfigChangeRecent } from "@dappnode/stakers";
import {
  Category,
  InstalledPackageData,
  Network,
  NotificationPayload,
  PackageContainer,
  Priority,
  Status
} from "@dappnode/types";
import { prettyDnpName, runAtMostEvery } from "@dappnode/utils";
import { ClientAlert, ClientContainer, ClientHistory, SelectedClient, getClientAlerts } from "./getClientAlerts.js";

const CHECK_INTERVAL = 60 * 1000; // 1 minute
const CORRELATION_ID = "dappmanager-staking-client-down";

/** Networks with a page in Stakers, and how to name them */
const networks: { network: Network; name: string; category: Category }[] = [
  { network: Network.Mainnet, name: "Ethereum", category: Category.ethereum },
  { network: Network.Gnosis, name: "Gnosis", category: Category.gnosis },
  { network: Network.Hoodi, name: "Hoodi", category: Category.hoodi },
  { network: Network.Sepolia, name: "Sepolia", category: Category.sepolia },
  { network: Network.Lukso, name: "Lukso", category: Category.lukso }
];

let history: Record<string, ClientHistory> = {};

/**
 * Clients selected in Stakers. The signer has no stored selection: it is
 * needed whenever it is installed and a consensus client is selected
 */
function getSelectedClients(execution: Execution, consensus: Consensus, signer: Signer): SelectedClient[] {
  return networks.flatMap(({ network }) => {
    const executionDnpName = execution.DbHandlers[network].get();
    const consensusDnpName = consensus.DbHandlers[network].get();
    const clients: SelectedClient[] = [];
    if (executionDnpName) clients.push({ network, role: "execution", dnpName: executionDnpName });
    if (consensusDnpName) {
      clients.push({ network, role: "consensus", dnpName: consensusDnpName });
      clients.push({ network, role: "signer", dnpName: signer.getSignerDnpName(network) });
    }
    return clients;
  });
}

/** Packages that are stopped by the dappmanager itself right now, which has its own feedback */
export function isPaused({ network, dnpName }: SelectedClient, dnp?: InstalledPackageData): boolean {
  const isDiskFull = Object.values(db.diskUsageThreshold.getAll()).some(Boolean);
  // They stay stopped for a while after the disk is no longer full
  const stoppedByDiskUsage = db.diskUsageStoppedContainers.get();
  const isStoppedByDiskUsage = dnp?.containers.some((c) => c.containerName in stoppedByDiskUsage);
  const isHeldByRestore =
    db.fullBackupRestoreHeldStopped.get().includes(dnpName) && !dnp?.containers.some((c) => c.running);
  return (
    isDiskFull ||
    isStoppedByDiskUsage ||
    isHeldByRestore ||
    packageIsInstalling(dnpName) ||
    isStakerConfigChangeRecent(network)
  );
}

async function getClientContainer({ containerId, serviceName, state }: PackageContainer): Promise<ClientContainer> {
  try {
    const { RestartCount } = await dockerContainerInspect(containerId);
    return { containerId, serviceName, state, restartCount: RestartCount };
  } catch (e) {
    // The container may have been removed since it was listed
    logs.debug(`Error inspecting container ${containerId}`, e);
    return { containerId, serviceName, state };
  }
}

export function formatClientAlert(
  alert: Exclude<ClientAlert, { type: "dismissed" }>
): Omit<NotificationPayload, "correlationId"> {
  const { dnpName, network, role } = alert.client;
  const { name: networkName, category } = networks.find((n) => n.network === network) || {
    name: network,
    category: Category.other
  };
  const name = prettyDnpName(dnpName);
  const purpose =
    role === "signer" ? `is the signer of your ${networkName} validators` : `is selected for staking on ${networkName}`;
  const common = {
    dnpName,
    category,
    priority: Priority.high,
    isBanner: true,
    isRemote: false
  };

  if (alert.type === "resolved")
    return {
      ...common,
      title: `${name} is running again`,
      body: `${name} ${purpose} and is running again.`,
      status: Status.resolved
    };

  const problem = alert.reason === "restarting" ? "keeps restarting" : "is not running";
  return {
    ...common,
    title: `${name} ${problem}`,
    body: `${name} ${purpose} and ${problem}. Affected services: ${alert.services.join(", ")}.`,
    status: Status.triggered,
    callToAction: {
      title: "Open package",
      url: `http://my.dappnode/packages/my/${dnpName}/info`
    }
  };
}

function isAlertEnabled(): boolean {
  const customEndpoint = notifications
    .getEndpointsIfExists(params.dappmanagerDnpName, true)
    ?.customEndpoints?.find((endpoint) => endpoint.correlationId === CORRELATION_ID);
  return customEndpoint?.enabled ?? true;
}

async function sendClientAlert(alert: ClientAlert): Promise<void> {
  const dnpName = alert.type === "dismissed" ? alert.dnpName : alert.client.dnpName;
  // One id per package: the notifier and the UI keep a single banner per id
  const correlationId = `${CORRELATION_ID}-${dnpName}`;

  if (alert.type === "dismissed") await notifications.setNotificationSeenByCorrelationID(correlationId);
  else await notifications.sendNotification({ ...formatClientAlert(alert), correlationId });

  const others = db.stakingClientsDownAlerted.get().filter((name) => name !== dnpName);
  db.stakingClientsDownAlerted.set(alert.type === "triggered" ? [...others, dnpName] : others);
}

/**
 * Sends a notification when a client selected for staking, or the signer, is
 * down, and another one when it is back. It never starts or stops anything
 */
async function checkStakingClients(execution: Execution, consensus: Consensus, signer: Signer): Promise<void> {
  try {
    const selected = getSelectedClients(execution, consensus, signer);
    const alerted = db.stakingClientsDownAlerted.get();
    if (selected.length === 0 && alerted.length === 0) return;

    const dnps = await listPackages();
    const containersByDnp: Record<string, ClientContainer[]> = {};
    const paused: string[] = [];
    for (const client of selected) {
      const dnp = dnps.find(({ dnpName }) => dnpName === client.dnpName);
      if (dnp) containersByDnp[client.dnpName] = await Promise.all(dnp.containers.map(getClientContainer));
      if (isPaused(client, dnp)) paused.push(client.dnpName);
    }

    const result = getClientAlerts({ now: Date.now(), selected, containersByDnp, paused, alerted, history });
    history = result.history;
    if (result.alerts.length === 0) return;

    // Without the notifier the alerts would be lost. They are decided again in the next check
    const { isNotifierRunning } = await notifications.notificationsPackageStatus();
    if (!isNotifierRunning) return;

    const isEnabled = isAlertEnabled();
    for (const alert of result.alerts) {
      if (alert.type === "triggered" && !isEnabled) continue;
      await sendClientAlert(alert).catch((e) => logs.error("Error sending staking client notification", e));
    }
  } catch (e) {
    logs.error("Error checking the clients selected for staking", e);
  }
}

/**
 * Staking clients health daemon.
 * Periodically checks that the clients selected for staking are running
 */
export function startStakingClientsHealthDaemon(
  signal: AbortSignal,
  execution: Execution,
  consensus: Consensus,
  signer: Signer
): void {
  runAtMostEvery(() => checkStakingClients(execution, consensus, signer), CHECK_INTERVAL, signal);
}
