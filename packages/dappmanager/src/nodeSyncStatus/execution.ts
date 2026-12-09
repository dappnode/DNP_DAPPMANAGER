import { ClientData, ClientDetail, DashboardSupportedNetwork, NodeStatusReport } from "@dappnode/types";
import { ProgressTracker } from "./progressTracker.js";
import {
  ClientResponseError,
  fetchJson,
  formatDuration,
  formatNumber,
  shortMessage,
  syncingPercent,
  toNumber,
  yesNo
} from "./utils.js";

/** Age of the latest block after which the EC counts as behind, whatever eth_syncing says */
export const EC_HEAD_MAX_AGE_SECONDS = 3 * 60;

export const WAITING_FOR_CONSENSUS = "Waiting for the consensus client";

const ecHost = (network: DashboardSupportedNetwork) => `execution.${network}.dncore.dappnode`;

/** What the EC's standard JSON-RPC returned, before interpretation */
export type ExecutionRaw = {
  name: string;
  syncing: false | Record<string, unknown>;
  head: { number: number; timestamp: number };
  peers: number;
};

/** What the CC tells about the chain, for judging the EC */
export type ConsensusContext = {
  reachable: boolean;
  /** True if the CC head is at the wall clock, so the CC is driving the EC with current forkchoice updates */
  atHead: boolean;
  /** Slot length, which is also about the time per execution block. Null if unknown */
  secondsPerSlot: number | null;
};

/** JSON-RPC port of an EC that does not declare one in its manifest */
export const DEFAULT_EC_RPC_PORT = 8545;

async function ecRpc<T>(url: string, method: string, params: unknown[] = []): Promise<T> {
  const data = (await fetchJson(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", method, params, id: 1 })
  })) as { result?: T; error?: { message?: unknown } };
  if (data.error) {
    const message = typeof data.error.message === "string" ? `: ${shortMessage(data.error.message)}` : "";
    throw new ClientResponseError(`${method} failed${message}`);
  }
  return data.result as T;
}

/** The EC is reached through the alias of its role, on the JSON-RPC port its package declares */
export async function fetchExecution(
  network: DashboardSupportedNetwork,
  rpcPort = DEFAULT_EC_RPC_PORT
): Promise<ExecutionRaw> {
  const url = `http://${ecHost(network)}:${rpcPort}`;
  const [version, syncing, peerCount, block] = await Promise.all([
    ecRpc<string>(url, "web3_clientVersion"),
    ecRpc<false | Record<string, unknown>>(url, "eth_syncing"),
    ecRpc<string>(url, "net_peerCount"),
    ecRpc<{ number: string; timestamp: string } | null>(url, "eth_getBlockByNumber", ["latest", false])
  ]);
  if (!block) throw new ClientResponseError("eth_getBlockByNumber returned no latest block");
  return {
    name: version.split("/")[0],
    syncing,
    head: { number: toNumber(block.number) ?? 0, timestamp: toNumber(block.timestamp) ?? 0 },
    peers: toNumber(peerCount) ?? 0
  };
}

/**
 * The EC counts as synced only if its latest block is recent: clients report eth_syncing false before
 * reaching the head (a snap sync, a restart while the CC is silent) and an object long after reaching it
 * (indexing, old receipts). The check uses time, not block numbers, because the CC cannot give the
 * execution block number of its head from the Gloas fork on.
 *
 * What the client is doing while it is behind comes from the status report its package prints. Without
 * one, the catch-up is measured by how fast the timestamp of the latest block closes on the clock.
 */
export function evaluateExecution(
  raw: ExecutionRaw,
  report: NodeStatusReport | null,
  cc: ConsensusContext,
  nowMs: number,
  tracker: ProgressTracker,
  trackerKey: string
): NonNullable<ClientData> {
  const { head, peers } = raw;
  const { secondsPerSlot } = cc;
  const nowSeconds = nowMs / 1000;
  const headAgeSeconds = Math.max(0, Math.round(nowSeconds - head.timestamp));

  const issues = [...new Set([...(peers === 0 ? ["No peers"] : []), ...(report?.issues ?? [])])];
  const details = getExecutionDetails(raw, headAgeSeconds, report);
  const base = { name: raw.name, currentBlock: head.number, peers, details, ...(issues.length ? { issues } : {}) };

  if (headAgeSeconds <= EC_HEAD_MAX_AGE_SECONDS) {
    tracker.reset(trackerKey);
    const background = report?.background;
    return { ...base, state: "synced", isSynced: true, progress: 100, ...(background ? { background } : {}) };
  }

  // The time behind is only meaningful once the EC has a block of its own
  const timeBehind =
    head.number > 0
      ? {
          unit: "blocks" as const,
          seconds: headAgeSeconds,
          ...(secondsPerSlot ? { count: Math.round(headAgeSeconds / secondsPerSlot), approximate: true } : {})
        }
      : undefined;
  const waitingPhase = cc.reachable ? "Waiting for the consensus client to sync" : WAITING_FOR_CONSENSUS;
  const waiting = (): NonNullable<ClientData> => {
    tracker.reset(trackerKey);
    return { ...base, state: "waiting", isSynced: false, progress: 0, phase: waitingPhase, phaseProgress: null };
  };

  // The client has nothing to sync towards: it waits for a CC, or is about to start if one is at the head
  if (report?.awaitingTarget) {
    if (!cc.atHead) return waiting();
    tracker.reset(trackerKey);
    const phase = report.phase ?? "Starting to sync";
    return withPeersCheck({ ...base, state: "syncing", isSynced: false, progress: 0, phase, phaseProgress: null });
  }

  // A phase the package measures in blocks: progress, blocks left and time left are computed from them
  if (report?.position !== undefined && report.target !== undefined && report.target > report.position) {
    const phase = report.phase ?? "Syncing";
    const blocksBehind = report.target - report.position;
    const observation = tracker.observe(trackerKey, phase, report.position, nowMs);
    const phaseProgress = syncingPercent(report.position - observation.baseline, report.target - observation.baseline);
    const behind = {
      count: blocksBehind,
      unit: "blocks" as const,
      ...(secondsPerSlot ? { seconds: Math.round(blocksBehind * secondsPerSlot) } : {})
    };
    if (observation.isStalled) return stalled(base, phaseProgress, behind);

    // The chain grows about one block per slot, so the gap closes at the sync rate minus that
    const chainRate = secondsPerSlot ? 1 / secondsPerSlot : 0;
    const closingRate = observation.ratePerSecond !== null ? observation.ratePerSecond - chainRate : null;
    return withPeersCheck({
      ...base,
      state: "syncing",
      isSynced: false,
      progress: phaseProgress ?? 0,
      phase,
      phaseProgress,
      behind,
      ...getEta(blocksBehind, closingRate)
    });
  }

  // A phase the package measures as a percentage of its own work, or only names
  if (report?.phase || report?.progress !== undefined) {
    const phase = report.phase ?? "Syncing";
    const phaseProgress = report.progress !== undefined ? syncingPercent(report.progress, 100) : null;
    let eta: { etaSeconds?: number } = {};
    if (report.progress !== undefined) {
      const { ratePerSecond } = tracker.observe(trackerKey, phase, report.progress, nowMs);
      eta = getEta(100 - report.progress, ratePerSecond);
    } else {
      tracker.reset(trackerKey);
    }
    return withPeersCheck({
      ...base,
      state: "syncing",
      isSynced: false,
      progress: phaseProgress ?? 0,
      phase,
      phaseProgress,
      ...(timeBehind ? { behind: timeBehind } : {}),
      ...eta
    });
  }

  // Nothing tells what the client is doing. Without a CC at the head nothing drives it either
  if (!cc.atHead) return waiting();

  const phase = "Catching up";
  if (!timeBehind) {
    tracker.reset(trackerKey);
    return withPeersCheck({ ...base, state: "syncing", isSynced: false, progress: 0, phase, phaseProgress: null });
  }

  // Catching up is measured in chain time: the timestamp of the latest block closing on the clock
  const observation = tracker.observe(trackerKey, phase, head.timestamp, nowMs);
  const phaseProgress = syncingPercent(head.timestamp - observation.baseline, nowSeconds - observation.baseline);
  if (observation.isStalled) return stalled(base, phaseProgress, timeBehind);

  // The clock moves one second per second, so the gap closes at the rate of chain time minus that
  const closingRate = observation.ratePerSecond !== null ? observation.ratePerSecond - 1 : null;
  return withPeersCheck({
    ...base,
    state: "syncing",
    isSynced: false,
    progress: phaseProgress ?? 0,
    phase,
    phaseProgress,
    behind: timeBehind,
    ...getEta(headAgeSeconds, closingRate)
  });
}

type Base = Pick<NonNullable<ClientData>, "name" | "currentBlock" | "peers" | "details" | "issues">;

function stalled(
  base: Base,
  phaseProgress: number | null,
  behind: NonNullable<ClientData>["behind"]
): NonNullable<ClientData> {
  return withPeersCheck({
    ...base,
    state: "stalled",
    isSynced: false,
    progress: phaseProgress ?? 0,
    phase: "Not making progress",
    phaseProgress,
    behind
  });
}

/** Time left for a gap that closes at a rate per second, when the rate is known and positive */
function getEta(gap: number, closingRate: number | null): { etaSeconds?: number } {
  return closingRate !== null && closingRate > 0 ? { etaSeconds: Math.round(gap / closingRate) } : {};
}

/** What the status is based on, as readable lines: never the raw eth_syncing object, which can be long */
function getExecutionDetails(
  raw: ExecutionRaw,
  headAgeSeconds: number,
  report: NodeStatusReport | null
): ClientDetail[] {
  const { head, syncing } = raw;
  const details: ClientDetail[] = [
    {
      label: "Latest block",
      value: head.number > 0 ? `${formatNumber(head.number)}, ${formatDuration(headAgeSeconds)} old` : "Genesis"
    },
    { label: "Reports syncing", value: yesNo(syncing !== false) }
  ];
  if (syncing !== false) {
    const current = toNumber(syncing.currentBlock);
    const highest = toNumber(syncing.highestBlock);
    if (current !== null && highest !== null && highest > 0) {
      details.push({ label: "Sync position", value: `${formatNumber(current)} of ${formatNumber(highest)}` });
    }
  }
  // Tells whether the phase shown comes from the package or is the generic one
  details.push({ label: "Package status report", value: yesNo(report !== null) });
  return [...details, ...(report?.details ?? [])];
}

/** A client that is not synced and has no peers cannot progress, whatever phase it is in */
function withPeersCheck(data: NonNullable<ClientData>): NonNullable<ClientData> {
  if (data.peers !== 0) return data;
  return { ...data, state: "stalled", phase: `No peers (${data.phase ?? "syncing"})` };
}
