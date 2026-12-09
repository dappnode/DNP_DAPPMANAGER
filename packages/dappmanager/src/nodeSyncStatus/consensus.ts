import { ClientData, ClientDetail, DashboardSupportedNetwork } from "@dappnode/types";
import { ProgressTracker } from "./progressTracker.js";
import { fetchJson, fetchOptional, formatNumber, syncingPercent, toNumber, yesNo } from "./utils.js";

/** Slots the CC head may trail the wall clock and still count as at the head (missed slots are normal) */
export const CC_HEAD_TOLERANCE_SLOTS = 8;
const OPTIONAL_REQUEST_TIMEOUT_MS = 2_000;

/** Beacon API port of a CC that does not declare one in its manifest */
export const DEFAULT_CC_API_PORT = 3500;

const ccBaseUrl = (network: DashboardSupportedNetwork, apiPort: number) =>
  `http://beacon-chain.${network}.dncore.dappnode:${apiPort}`;

export type ConsensusClock = { genesisTime: number; secondsPerSlot: number };

/** What the CC's standard beacon API returned, before interpretation */
export type ConsensusRaw = {
  name: string;
  syncing: {
    is_syncing: boolean;
    head_slot: string;
    sync_distance: string;
    is_optimistic?: boolean;
    el_offline?: boolean;
  };
  peers: number;
  /** Null if genesis or spec could not be read: then only sync_distance tells how far behind the CC is */
  clock: ConsensusClock | null;
};

export type ConsensusEvaluation = {
  data: NonNullable<ClientData>;
  /** True if the CC head is at the wall clock, whether or not its EC has validated it */
  atHead: boolean;
  /** Slot length of the network, null if the CC's spec could not be read */
  secondsPerSlot: number | null;
};

/** The spec is large and rarely changes, so the clock is read again only after this long (a client update can change it) */
const CLOCK_MAX_AGE_MS = 60 * 60 * 1000;
const clockCache = new Map<DashboardSupportedNetwork, { clock: ConsensusClock; readAtMs: number }>();

async function getClock(network: DashboardSupportedNetwork, apiPort: number): Promise<ConsensusClock | null> {
  const cached = clockCache.get(network);
  if (cached && Date.now() - cached.readAtMs < CLOCK_MAX_AGE_MS) return cached.clock;
  const clock = await fetchOptional(async (signal) => {
    const [genesis, spec] = (await Promise.all([
      fetchJson(`${ccBaseUrl(network, apiPort)}/eth/v1/beacon/genesis`, { signal }),
      fetchJson(`${ccBaseUrl(network, apiPort)}/eth/v1/config/spec`, { signal })
    ])) as [{ data: { genesis_time: string } }, { data: Record<string, unknown> }];
    const genesisTime = toNumber(genesis.data.genesis_time);
    const secondsPerSlot = getSecondsPerSlot(spec.data);
    if (genesisTime === null || secondsPerSlot === null) return null;
    return { genesisTime, secondsPerSlot };
  }, OPTIONAL_REQUEST_TIMEOUT_MS);
  if (clock) clockCache.set(network, { clock, readAtMs: Date.now() });
  // A failed refresh keeps the last known clock rather than losing the wall-clock check
  return clock ?? cached?.clock ?? null;
}

/**
 * Slot length from the CC's spec. Newer specs give it in milliseconds as SLOT_DURATION_MS and no longer
 * define SECONDS_PER_SLOT, which older clients still serve.
 */
export function getSecondsPerSlot(spec: Record<string, unknown>): number | null {
  const milliseconds = toNumber(spec.SLOT_DURATION_MS);
  if (milliseconds !== null && milliseconds > 0) return milliseconds / 1000;
  const seconds = toNumber(spec.SECONDS_PER_SLOT);
  return seconds !== null && seconds > 0 ? seconds : null;
}

/** The CC is reached through the alias of its role, on the beacon API port its package declares */
export async function fetchConsensus(
  network: DashboardSupportedNetwork,
  apiPort = DEFAULT_CC_API_PORT
): Promise<ConsensusRaw> {
  const base = ccBaseUrl(network, apiPort);
  const [version, syncing, peerCount, clock] = await Promise.all([
    fetchJson(`${base}/eth/v1/node/version`) as Promise<{ data: { version: string } }>,
    fetchJson(`${base}/eth/v1/node/syncing`) as Promise<{ data: ConsensusRaw["syncing"] }>,
    fetchJson(`${base}/eth/v1/node/peer_count`) as Promise<{ data: { connected: string } }>,
    getClock(network, apiPort)
  ]);
  return {
    name: version.data.version.split("/")[0],
    syncing: syncing.data,
    peers: toNumber(peerCount.data.connected) ?? 0,
    clock
  };
}

/**
 * Clients disagree on what is_syncing means: some report false while stalled, without peers, just after a
 * restart, or with their EC still syncing. So the head is checked against the wall clock, and a node only
 * counts as synced when its head is current, validated by its EC (not optimistic) and its EC is online.
 */
export function evaluateConsensus(
  raw: ConsensusRaw,
  nowMs: number,
  tracker: ProgressTracker,
  trackerKey: string
): ConsensusEvaluation {
  const { syncing, peers, clock } = raw;
  const headSlot = toNumber(syncing.head_slot) ?? 0;
  const syncDistance = toNumber(syncing.sync_distance) ?? 0;
  const wallSlot = clock ? Math.floor((nowMs / 1000 - clock.genesisTime) / clock.secondsPerSlot) : null;
  const slotsBehind = wallSlot !== null ? Math.max(0, wallSlot - headSlot) : syncDistance;
  const atHead = slotsBehind <= CC_HEAD_TOLERANCE_SLOTS && (wallSlot !== null || !syncing.is_syncing);

  const issues: string[] = [];
  if (peers === 0) issues.push("No peers");
  if (syncing.el_offline) issues.push("Execution client offline");

  const details: ClientDetail[] = [
    { label: "Head slot", value: formatNumber(headSlot) },
    ...(wallSlot !== null ? [{ label: "Current slot", value: formatNumber(wallSlot) }] : []),
    { label: "Slots behind", value: formatNumber(slotsBehind) },
    { label: "Reports syncing", value: yesNo(syncing.is_syncing) },
    ...(typeof syncing.is_optimistic === "boolean"
      ? [{ label: "Optimistic", value: yesNo(syncing.is_optimistic) }]
      : []),
    ...(typeof syncing.el_offline === "boolean"
      ? [{ label: "Execution client online", value: yesNo(!syncing.el_offline) }]
      : [])
  ];
  const base = { name: raw.name, currentBlock: headSlot, peers, details, ...(issues.length ? { issues } : {}) };
  const secondsPerSlot = clock?.secondsPerSlot ?? null;

  if (atHead) {
    tracker.reset(trackerKey);
    if (syncing.el_offline || syncing.is_optimistic) {
      const phase = syncing.el_offline ? "Execution client offline" : "Waiting for the execution client to sync";
      return {
        atHead,
        secondsPerSlot,
        data: { ...base, state: "waiting", isSynced: false, progress: 0, phase, phaseProgress: null }
      };
    }
    return { atHead, secondsPerSlot, data: { ...base, state: "synced", isSynced: true, progress: 100 } };
  }

  const behind = {
    count: slotsBehind,
    unit: "slots" as const,
    ...(clock ? { seconds: slotsBehind * clock.secondsPerSlot } : {})
  };

  if (peers === 0) {
    return {
      atHead,
      secondsPerSlot,
      data: { ...base, state: "stalled", isSynced: false, progress: 0, phase: "No peers", phaseProgress: null, behind }
    };
  }

  const phase = "Syncing the beacon chain";
  const observation = tracker.observe(trackerKey, phase, headSlot, nowMs);
  const phaseProgress =
    wallSlot !== null ? syncingPercent(headSlot - observation.baseline, wallSlot - observation.baseline) : null;

  if (observation.isStalled) {
    return {
      atHead,
      secondsPerSlot,
      data: {
        ...base,
        state: "stalled",
        isSynced: false,
        progress: phaseProgress ?? 0,
        phase: "Not making progress",
        phaseProgress,
        behind
      }
    };
  }

  // The wall clock moves one slot per slot time, so the gap closes at the sync rate minus that
  const closingRate =
    observation.ratePerSecond !== null && clock ? observation.ratePerSecond - 1 / clock.secondsPerSlot : null;
  const etaSeconds = closingRate !== null && closingRate > 0 ? Math.round(slotsBehind / closingRate) : undefined;

  return {
    atHead,
    secondsPerSlot,
    data: {
      ...base,
      state: "syncing",
      isSynced: false,
      progress: phaseProgress ?? 0,
      phase,
      phaseProgress,
      behind,
      ...(etaSeconds !== undefined ? { etaSeconds } : {})
    }
  };
}
