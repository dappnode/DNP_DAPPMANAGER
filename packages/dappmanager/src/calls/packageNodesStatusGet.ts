import { listPackages } from "@dappnode/dockerapi";
import {
  ClientResult,
  DashboardSupportedNetwork,
  InstalledPackageData,
  Network,
  NodeDeclaration,
  NodeStatus,
  PackageContainer,
  PackageNodeStatus
} from "@dappnode/types";
import { progressTracker } from "../nodeSyncStatus/progressTracker.js";
import { evaluateReportedNode, isReportedNodeSynced, ReportRead, Requirement } from "../nodeSyncStatus/reportedNode.js";
import { getReportedNodes, readHealthcheckReport, readHttpReport, toPort } from "../nodeSyncStatus/statusReport.js";
import { isConnectionError } from "../nodeSyncStatus/utils.js";
import { consensusClientsGetByNetworks } from "./consensusClientGet.js";
import { executionClientsGetByNetworks } from "./executionClientGet.js";
import { getNodeStatus } from "./nodeStatusGet.js";

/** Networks whose execution and consensus clients the dappmanager judges itself */
const stakingNetworks: readonly string[] = [
  Network.Mainnet,
  Network.Gnosis,
  Network.Lukso,
  Network.Hoodi,
  Network.Sepolia
] satisfies DashboardSupportedNetwork[];

/** Several nodes can require the same staking client, and the dashboard polls: its status is reused for this long */
const STAKING_STATUS_TTL_MS = 10_000;
const stakingStatusCache = new Map<string, { atMs: number; status: Promise<NodeStatus> }>();

function getStakingStatus(network: DashboardSupportedNetwork, nowMs: number): Promise<NodeStatus> {
  const cached = stakingStatusCache.get(network);
  if (cached && nowMs - cached.atMs < STAKING_STATUS_TTL_MS) return cached.status;
  const status = getNodeStatus(network);
  stakingStatusCache.set(network, { atMs: nowMs, status });
  return status;
}

type DeclaredNode = {
  dnp: InstalledPackageData;
  serviceName: string;
  node: NodeDeclaration;
  container: PackageContainer | undefined;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Reads the report of a node from the source its package declares */
async function readReport({ node, container }: DeclaredNode, nowMs: number): Promise<ReportRead> {
  if (!container?.running) return { kind: "stopped" };
  try {
    if (node.report === "healthcheck") {
      const { report, isStarting } = await readHealthcheckReport(container.containerName, nowMs);
      if (report) return { kind: "report", report };
      return { kind: isStarting ? "pending" : "none" };
    }

    const http = isRecord(node.report) && isRecord(node.report.http) ? node.report.http : null;
    const port = toPort(http?.port);
    const path = typeof http?.path === "string" && http.path.startsWith("/") ? http.path : null;
    if (!port || !path || !container.ip) return { kind: "none" };
    const report = await readHttpReport(container.ip, port, path);
    return report ? { kind: "report", report } : { kind: "none" };
  } catch (e) {
    // A server that is not listening yet is a node still starting
    return { kind: isConnectionError(e) ? "pending" : "none" };
  }
}

const isSynced = (result: ClientResult): boolean =>
  result !== null && !("error" in result) && result.state === "synced";

function describeRequirement(network: string, role: string): string {
  const chain = network === Network.Mainnet ? "Ethereum" : network.charAt(0).toUpperCase() + network.slice(1);
  return role === "execution" || role === "consensus" ? `${chain} ${role} client` : `${chain} ${role}`;
}

/**
 * Tells whether a node another one requires is ready. A staking client is judged as on its own card, and
 * any other node by its own report. A requirement on anything else cannot be checked.
 */
async function resolveRequirement(
  { network, role }: { network: string; role: string },
  installed: Set<string>,
  reportedSynced: Map<string, boolean>,
  nowMs: number
): Promise<Requirement> {
  const label = describeRequirement(network, role);
  try {
    if (stakingNetworks.includes(network) && (role === "execution" || role === "consensus")) {
      const stakingNetwork = network as DashboardSupportedNetwork;
      const getClients = role === "execution" ? executionClientsGetByNetworks : consensusClientsGetByNetworks;
      const dnpName = (await getClients({ networks: [stakingNetwork] }))[stakingNetwork];
      if (!dnpName || !installed.has(dnpName)) return { label, status: "missing" };
      const status = await getStakingStatus(stakingNetwork, nowMs);
      return { label, status: isSynced(role === "execution" ? status.ec : status.cc) ? "ready" : "notReady" };
    }

    const synced = reportedSynced.get(`${network}:${role}`);
    if (synced === undefined) return { label, status: "unknown" };
    return { label, status: synced ? "ready" : "notReady" };
  } catch {
    return { label, status: "unknown" };
  }
}

/**
 * Status of the nodes of other chains that installed packages declare in their manifest `nodes` field with
 * a `status-report` probe. Nothing here is specific to a chain: a package gets its node listed by declaring
 * it and printing the report.
 */
export async function packageNodesStatusGet(): Promise<PackageNodeStatus[]> {
  const dnps = await listPackages();
  const declared: DeclaredNode[] = dnps.flatMap((dnp) =>
    getReportedNodes(dnp.dnpName).map(({ serviceName, node }) => ({
      dnp,
      serviceName,
      node,
      container: dnp.containers.find((container) => container.serviceName === serviceName)
    }))
  );
  if (declared.length === 0) return [];

  const nowMs = Date.now();
  const reads = await Promise.all(declared.map((declaredNode) => readReport(declaredNode, nowMs)));

  // A node can require another reported node: that one counts as ready when its own report says so
  const reportedSynced = new Map<string, boolean>();
  declared.forEach(({ node }, i) => {
    const read = reads[i];
    const key = `${node.network}:${node.role}`;
    const synced = read.kind === "report" && isReportedNodeSynced(read.report, node, nowMs);
    reportedSynced.set(key, reportedSynced.get(key) || synced);
  });
  const installed = new Set(dnps.map((dnp) => dnp.dnpName));

  return Promise.all(
    declared.map(async ({ dnp, serviceName, node }, i) => {
      const read = reads[i];
      const required = Array.isArray(node.requires) ? node.requires.filter(isRequirementDeclaration) : [];
      const requirements = await Promise.all(
        required.map((requirement) => resolveRequirement(requirement, installed, reportedSynced, nowMs))
      );
      // A package with several nodes names each by its service
      const shortName = dnp.dnpName.split(".")[0];
      const nodesOfPackage = declared.filter((other) => other.dnp.dnpName === dnp.dnpName).length;
      return {
        dnpName: dnp.dnpName,
        serviceName,
        network: typeof node.network === "string" && node.network ? node.network : null,
        role: typeof node.role === "string" && node.role ? node.role : "node",
        unit: (read.kind === "report" && read.report.unit) || "blocks",
        result: evaluateReportedNode({
          name: nodesOfPackage > 1 ? `${shortName} ${serviceName}` : shortName,
          node,
          read,
          requirements,
          nowMs,
          tracker: progressTracker,
          trackerKey: `${dnp.dnpName}:${serviceName}`
        })
      };
    })
  );
}

function isRequirementDeclaration(value: unknown): value is { network: string; role: string } {
  return isRecord(value) && typeof value.network === "string" && typeof value.role === "string";
}
