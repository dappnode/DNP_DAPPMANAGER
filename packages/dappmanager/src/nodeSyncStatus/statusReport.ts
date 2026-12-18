import { dockerContainerInspect, listPackageNoThrow } from "@dappnode/dockerapi";
import { NodeDeclaration, NodeReportState, NodeStatusReport, nodeStatusReportLimits } from "@dappnode/types";
import { readManifestIfExists } from "@dappnode/utils";

const REPORT_STATES: readonly NodeReportState[] = ["starting", "syncing", "synced", "error"];
/** Healthcheck interval Docker uses when a compose sets none */
const DEFAULT_INTERVAL_SECONDS = 30;
/** A report older than this many healthcheck intervals no longer says what the node is doing */
const STALE_AFTER_INTERVALS = 3;

/** One run of a container's healthcheck, as Docker records it */
export type HealthLogEntry = { End?: string; Output?: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Text from a package is not trusted: control characters are removed and it is cut to a length that fits the UI */
function toText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const text = String(value)
    .replace(/\p{Cc}+/gu, " ")
    .trim();
  return text ? text.slice(0, maxLength) : undefined;
}

function toCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

/** Removes the keys a report left out, so they read as absent rather than undefined */
function compact<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

/**
 * Reads the status report from a healthcheck's output: the JSON object on its last line. Null if there is
 * none, it is too large, or it is not a report this version understands. Unknown fields are ignored.
 */
export function parseStatusReport(output: string): NodeStatusReport | null {
  const lastLine = output
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1);
  if (!lastLine || Buffer.byteLength(lastLine) > nodeStatusReportLimits.maxBytes) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(lastLine);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.version !== 1) return null;
  const state = REPORT_STATES.find((s) => s === parsed.state);
  if (!state) return null;

  const limits = nodeStatusReportLimits;
  const progress =
    typeof parsed.progress === "number" && Number.isFinite(parsed.progress)
      ? Math.max(0, Math.min(100, parsed.progress))
      : undefined;
  const issues = Array.isArray(parsed.issues)
    ? parsed.issues.flatMap((issue) => toText(issue, limits.issueLength) ?? []).slice(0, limits.maxIssues)
    : [];
  const details = Array.isArray(parsed.details)
    ? parsed.details
        .flatMap((detail) => {
          if (!isRecord(detail)) return [];
          const label = toText(detail.label, limits.detailLabelLength);
          const value = toText(detail.value, limits.detailValueLength);
          return label && value ? [{ label, value }] : [];
        })
        .slice(0, limits.maxDetails)
    : [];

  return compact({
    version: 1 as const,
    state,
    phase: toText(parsed.phase, limits.phaseLength),
    progress,
    height: toCount(parsed.height),
    headTime: toCount(parsed.headTime),
    position: toCount(parsed.position),
    target: toCount(parsed.target),
    unit: toText(parsed.unit, 20),
    peers: toCount(parsed.peers),
    awaitingTarget: parsed.awaitingTarget === true ? true : undefined,
    background: toText(parsed.background, limits.phaseLength),
    issues: issues.length > 0 ? issues : undefined,
    details: details.length > 0 ? details : undefined
  });
}

/** The report of the latest healthcheck run, or null if that run is too old to trust or printed no report */
export function getLatestReport(
  log: HealthLogEntry[] | undefined,
  intervalSeconds: number,
  nowMs: number
): NodeStatusReport | null {
  const latest = log?.at(-1);
  if (!latest?.Output || !latest.End) return null;
  const endedMs = Date.parse(latest.End);
  if (!Number.isFinite(endedMs)) return null;
  if (nowMs - endedMs > STALE_AFTER_INTERVALS * intervalSeconds * 1000) return null;
  return parseStatusReport(latest.Output);
}

/** The node a package declares for a role in its manifest `nodes` field, with the service that runs it */
export function getNodeDeclaration(
  dnpName: string | null | undefined,
  role: string
): { serviceName: string; node: NodeDeclaration } | null {
  if (!dnpName) return null;
  try {
    const nodes = readManifestIfExists(dnpName)?.nodes;
    if (!isRecord(nodes)) return null;
    const serviceName = Object.keys(nodes).find((name) => isRecord(nodes[name]) && nodes[name].role === role);
    return serviceName ? { serviceName, node: nodes[serviceName] } : null;
  } catch {
    return null;
  }
}

/** A port a package declares, if it is one a client can listen on */
export function toPort(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value < 65536 ? value : undefined;
}

/** Every node a package declares in its manifest `nodes` field with a `status-report` probe */
export function getReportedNodes(dnpName: string): { serviceName: string; node: NodeDeclaration }[] {
  try {
    const nodes = readManifestIfExists(dnpName)?.nodes;
    if (!isRecord(nodes)) return [];
    return Object.entries(nodes).flatMap(([serviceName, node]) =>
      isRecord(node) && isRecord(node.probe) && node.probe.kind === "status-report" ? [{ serviceName, node }] : []
    );
  } catch {
    return [];
  }
}

/**
 * The report in the latest run of a container's healthcheck, and whether Docker still counts the container
 * as starting, which it does until the first run succeeds or the start period ends.
 */
export async function readHealthcheckReport(
  containerName: string,
  nowMs: number
): Promise<{ report: NodeStatusReport | null; isStarting: boolean }> {
  const inspect = await dockerContainerInspect(containerName);
  // Docker gives the interval in nanoseconds, and 0 when the image or compose leaves the default
  const intervalNs = inspect.Config?.Healthcheck?.Interval ?? 0;
  const intervalSeconds = intervalNs > 0 ? intervalNs / 1e9 : DEFAULT_INTERVAL_SECONDS;
  const health = inspect.State?.Health;
  return { report: getLatestReport(health?.Log, intervalSeconds, nowMs), isStarting: health?.Status === "starting" };
}

const HTTP_REPORT_TIMEOUT_MS = 3_000;

/** The report a node serves over HTTP, on the port and path its package declares. Throws if it cannot be reached */
export async function readHttpReport(ip: string, port: number, path: string): Promise<NodeStatusReport | null> {
  const response = await fetch(`http://${ip}:${port}${path}`, { signal: AbortSignal.timeout(HTTP_REPORT_TIMEOUT_MS) });
  if (!response.ok) return null;
  // A report is one short line: anything much larger is something else, and is not read
  const length = Number(response.headers.get("content-length") ?? 0);
  if (length > 8 * nodeStatusReportLimits.maxBytes) return null;
  return parseStatusReport(await response.text());
}

/**
 * The status report of the node a package runs for a role, read from its container's healthcheck. Null
 * unless the package declares the node in its manifest `nodes` field with `report: healthcheck`, so a
 * healthcheck that prints something else is never mistaken for a report.
 */
export async function getNodeStatusReport(
  dnpName: string | null | undefined,
  role: string,
  nowMs: number
): Promise<NodeStatusReport | null> {
  try {
    const declaration = getNodeDeclaration(dnpName, role);
    if (!dnpName || declaration?.node.report !== "healthcheck") return null;

    const dnp = await listPackageNoThrow({ dnpName });
    const container = dnp?.containers.find((c) => c.serviceName === declaration.serviceName);
    if (!container) return null;

    return (await readHealthcheckReport(container.containerName, nowMs)).report;
  } catch {
    return null;
  }
}
