import { ClientData, ClientDetail, ClientResult, NodeDeclaration, NodeStatusReport } from "@dappnode/types";
import { ProgressTracker } from "./progressTracker.js";
import { formatDuration, formatNumber, syncingPercent } from "./utils.js";

/** What reading the status report of a node gave */
export type ReportRead =
  | { kind: "report"; report: NodeStatusReport }
  /** The container is not running */
  | { kind: "stopped" }
  /** The container runs and its first report is not out yet */
  | { kind: "pending" }
  /** The container runs but gives no report that can be used */
  | { kind: "none" };

/**
 * A node this one requires, as far as the dappmanager can tell:
 * - ready: installed and synced
 * - notReady: installed and not synced
 * - missing: not installed here. The node may still use one somewhere else, so this is not a problem by itself
 * - unknown: not a node the dappmanager tracks
 */
export type Requirement = { label: string; status: "ready" | "notReady" | "missing" | "unknown" };

const requirementStatus: Record<Requirement["status"], string> = {
  ready: "Synced",
  notReady: "Not synced",
  missing: "Not installed",
  unknown: "Not tracked"
};

const DEFAULT_UNIT = "blocks";

const capitalize = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

function getMaxHeadAge(node: NodeDeclaration): number | null {
  const value = node.probe?.maxHeadAgeSeconds;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function getHeadAge(report: NodeStatusReport, nowMs: number): number | null {
  return report.headTime !== undefined ? Math.max(0, Math.round(nowMs / 1000 - report.headTime)) : null;
}

/**
 * True if the node is at the head of its chain: its package says so and its latest block is not older than
 * the age the package declares for the chain. A report alone is not enough, since a client can keep
 * reporting synced while it stopped receiving blocks.
 */
export function isReportedNodeSynced(report: NodeStatusReport, node: NodeDeclaration, nowMs: number): boolean {
  if (report.state !== "synced") return false;
  const headAge = getHeadAge(report, nowMs);
  const maxHeadAge = getMaxHeadAge(node);
  return headAge === null || maxHeadAge === null || headAge <= maxHeadAge;
}

/**
 * Status of a node of any chain from the report its package prints. The package says what its client is
 * doing; whether the node is synced, waiting on a node it requires or stalled, and how long is left, is
 * decided here with the same rules for every chain:
 * - a phase with `position` and `target` is measured in blocks, with stall detection and time left
 * - a phase with `progress` is a percentage of the package's own work, never judged stalled
 * - a phase with neither is shown as the package names it
 * - no phase at all is a catch-up measured by how fast the time of the latest block closes on the clock
 */
export function evaluateReportedNode({
  name,
  node,
  read,
  requirements,
  nowMs,
  tracker,
  trackerKey
}: {
  name: string;
  node: NodeDeclaration;
  read: ReportRead;
  requirements: Requirement[];
  nowMs: number;
  tracker: ProgressTracker;
  trackerKey: string;
}): NonNullable<ClientResult> {
  const targetKey = `${trackerKey}:target`;
  const resetTracker = () => {
    tracker.reset(trackerKey);
    tracker.reset(targetKey);
  };

  if (read.kind !== "report") {
    resetTracker();
    if (read.kind === "stopped") return { error: "Container is not running", reason: "stopped" };
    if (read.kind === "pending") return { error: "Waiting for the first status report", reason: "starting" };
    return { error: "No recent status report from the package", reason: "unknown" };
  }

  const { report } = read;
  if (report.state === "starting") {
    resetTracker();
    const phase = report.phase
      ? {
          phase: report.phase,
          phaseProgress: report.progress !== undefined ? syncingPercent(report.progress, 100) : null
        }
      : {};
    return { error: "The node's API is not answering yet", reason: "starting", ...phase };
  }
  if (report.state === "error") {
    resetTracker();
    return { error: report.issues?.[0] ?? "The node reports an error" };
  }

  const unit = report.unit ?? DEFAULT_UNIT;
  const peers = report.peers ?? null;
  const headAgeSeconds = getHeadAge(report, nowMs);
  const notReady = requirements.filter((requirement) => requirement.status === "notReady");
  const issues = [
    ...new Set([
      ...(peers === 0 ? ["No peers"] : []),
      ...notReady.map(({ label }) => `${capitalize(label)} is not synced`),
      ...(report.issues ?? [])
    ])
  ];
  const base: Base = {
    name,
    currentBlock: report.height ?? 0,
    peers,
    details: getDetails(report, unit, headAgeSeconds, requirements),
    ...(issues.length ? { issues } : {})
  };

  if (isReportedNodeSynced(report, node, nowMs)) {
    resetTracker();
    const { background } = report;
    return { ...base, state: "synced", isSynced: true, progress: 100, ...(background ? { background } : {}) };
  }

  const { position, target, height } = report;
  const measuredInBlocks = position !== undefined && target !== undefined && target > position;
  const tellsNothing = !measuredInBlocks && report.progress === undefined && !report.phase;

  // The node cannot sync until a node it requires is ready, and reports nothing of its own to show
  if (notReady.length > 0 && (report.awaitingTarget || tellsNothing)) {
    resetTracker();
    const phase = `Waiting for the ${notReady[0].label}`;
    return { ...base, state: "waiting", isSynced: false, progress: 0, phase, phaseProgress: null };
  }

  if (report.awaitingTarget) {
    resetTracker();
    const phase = report.phase ?? "Starting to sync";
    return withPeersCheck({ ...base, state: "syncing", isSynced: false, progress: 0, phase, phaseProgress: null });
  }

  if (measuredInBlocks) {
    const phase = report.phase ?? "Syncing";
    const gap = target - position;
    const observation = tracker.observe(trackerKey, phase, position, nowMs);
    // How fast the chain grows is not known for an arbitrary chain, so it is measured from the target
    const targetRate = tracker.observe(targetKey, phase, target, nowMs).ratePerSecond;
    const phaseProgress = syncingPercent(position - observation.baseline, target - observation.baseline);
    const behind = { count: gap, unit };
    if (observation.isStalled) return stalled(base, phaseProgress, behind);

    const closingRate =
      observation.ratePerSecond !== null ? observation.ratePerSecond - Math.max(0, targetRate ?? 0) : null;
    return withPeersCheck({
      ...base,
      state: "syncing",
      isSynced: false,
      progress: phaseProgress ?? 0,
      phase,
      phaseProgress,
      behind,
      ...getEta(gap, closingRate)
    });
  }

  tracker.reset(targetKey);
  const timeBehind = headAgeSeconds !== null ? { unit, seconds: headAgeSeconds } : undefined;
  const blocksBehind =
    height !== undefined && target !== undefined && target > height ? { count: target - height, unit } : undefined;
  const behind = blocksBehind ?? timeBehind;

  // A phase the package measures as a percentage of its own work, or only names
  if (!tellsNothing) {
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
      ...(behind ? { behind } : {}),
      ...eta
    });
  }

  if (report.headTime === undefined || headAgeSeconds === null) {
    tracker.reset(trackerKey);
    return withPeersCheck({
      ...base,
      state: "syncing",
      isSynced: false,
      progress: 0,
      phase: "Syncing",
      phaseProgress: null,
      ...(behind ? { behind } : {})
    });
  }

  // Catching up is measured in chain time: the time of the latest block closing on the clock
  const phase = "Catching up";
  const nowSeconds = nowMs / 1000;
  const observation = tracker.observe(trackerKey, phase, report.headTime, nowMs);
  const phaseProgress = syncingPercent(report.headTime - observation.baseline, nowSeconds - observation.baseline);
  if (observation.isStalled) return stalled(base, phaseProgress, behind);

  // The clock moves one second per second, so the gap closes at the rate of chain time minus that
  const closingRate = observation.ratePerSecond !== null ? observation.ratePerSecond - 1 : null;
  return withPeersCheck({
    ...base,
    state: "syncing",
    isSynced: false,
    progress: phaseProgress ?? 0,
    phase,
    phaseProgress,
    ...(behind ? { behind } : {}),
    ...getEta(headAgeSeconds, closingRate)
  });
}

type Data = NonNullable<ClientData>;
type Base = Pick<Data, "name" | "currentBlock" | "peers" | "details" | "issues">;

function stalled(base: Base, phaseProgress: number | null, behind: Data["behind"]): Data {
  return withPeersCheck({
    ...base,
    state: "stalled",
    isSynced: false,
    progress: phaseProgress ?? 0,
    phase: "Not making progress",
    phaseProgress,
    ...(behind ? { behind } : {})
  });
}

/** Time left for a gap that closes at a rate per second, when the rate is known and positive */
function getEta(gap: number, closingRate: number | null): { etaSeconds?: number } {
  return closingRate !== null && closingRate > 0 ? { etaSeconds: Math.round(gap / closingRate) } : {};
}

/** A node that is not synced and has no peers cannot progress, whatever phase it is in */
function withPeersCheck(data: Data): Data {
  if (data.peers !== 0) return data;
  return { ...data, state: "stalled", phase: `No peers (${data.phase ?? "syncing"})` };
}

/** What the status is based on, as readable lines. Lines of the report follow, unless they repeat a label */
function getDetails(
  report: NodeStatusReport,
  unit: string,
  headAgeSeconds: number | null,
  requirements: Requirement[]
): ClientDetail[] {
  const details: ClientDetail[] = [];
  const age = headAgeSeconds !== null ? `${formatDuration(headAgeSeconds)} old` : null;
  if (report.height !== undefined) {
    const label = unit === DEFAULT_UNIT ? "Latest block" : "Height";
    details.push({ label, value: [formatNumber(report.height), age].filter(Boolean).join(", ") });
  } else if (age) {
    details.push({ label: "Latest block", value: age });
  }
  if (report.target !== undefined) details.push({ label: "Sync target", value: formatNumber(report.target) });
  details.push({ label: "Node reports", value: capitalize(report.state) });
  for (const { label, status } of requirements) {
    details.push({ label: capitalize(label), value: requirementStatus[status] });
  }

  const labels = new Set(details.map((detail) => detail.label));
  return [...details, ...(report.details ?? []).filter((detail) => !labels.has(detail.label))];
}
