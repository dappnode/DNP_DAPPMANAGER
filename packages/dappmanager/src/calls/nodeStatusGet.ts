import { listPackageNoThrow } from "@dappnode/dockerapi";
import { logs } from "@dappnode/logger";
import {
  ClientError,
  ClientErrorReason,
  ClientResult,
  DashboardSupportedNetwork,
  NodeStatusByNetwork,
  NodeStatusReport
} from "@dappnode/types";
import { evaluateConsensus, fetchConsensus } from "../nodeSyncStatus/consensus.js";
import { ConsensusContext, evaluateExecution, fetchExecution } from "../nodeSyncStatus/execution.js";
import { progressTracker } from "../nodeSyncStatus/progressTracker.js";
import { getNodeDeclaration, getNodeStatusReport, toPort } from "../nodeSyncStatus/statusReport.js";
import {
  ClientResponseError,
  describeConnectionError,
  isConnectionError,
  syncingPercent
} from "../nodeSyncStatus/utils.js";
import { consensusClientsGetByNetworks } from "./consensusClientGet.js";
import { executionClientsGetByNetworks } from "./executionClientGet.js";

/** Timeout in milliseconds for each individual client request group (EC or CC) */
const CLIENT_TIMEOUT_MS = 5_000;

class TimeoutError extends Error {}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

/** Runs a client request group within CLIENT_TIMEOUT_MS, returning its error instead of throwing */
async function settle<T>(promise: Promise<T>): Promise<Settled<T>> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const value = await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new TimeoutError(`Timeout after ${CLIENT_TIMEOUT_MS}ms`)), CLIENT_TIMEOUT_MS);
      })
    ]);
    return { ok: true, value };
  } catch (error) {
    return { ok: false, error };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Tells a client that is still starting (its container runs but its API does not answer yet, as during a
 * checkpoint or snapshot download) from one that is stopped or too busy to answer.
 */
async function getErrorReason(
  dnpName: string | null | undefined,
  error: unknown
): Promise<ClientErrorReason | undefined> {
  if (!dnpName) return undefined;
  const dnp = await listPackageNoThrow({ dnpName }).catch(() => null);
  if (!dnp || !dnp.containers.some((container) => container.running)) return "stopped";
  if (error instanceof TimeoutError) return "unresponsive";
  if (isConnectionError(error)) return "starting";
  return undefined;
}

/**
 * A short description for the dashboard. The full message, which for a parser or type error can quote
 * the response, only goes to the logs.
 */
function describeError(error: unknown): string {
  if (error instanceof TimeoutError) return `No answer within ${CLIENT_TIMEOUT_MS / 1000} s`;
  if (error instanceof ClientResponseError) return error.message;
  const connectionError = describeConnectionError(error);
  if (connectionError) return connectionError;
  // fetch() rejects with this TypeError for network failures other than the ones named above
  if (error instanceof TypeError && error.message === "fetch failed") return "Request failed";
  return "Unexpected response from the client";
}

async function toClientError(
  network: DashboardSupportedNetwork,
  layer: "execution" | "consensus",
  dnpName: string | null | undefined,
  error: unknown,
  report: NodeStatusReport | null = null
): Promise<ClientError> {
  const message = error instanceof Error ? error.message : String(error);
  logs.error(`Error fetching ${layer} client status for ${network}: ${message}`);
  const reason = await getErrorReason(dnpName, error);
  // A client whose API is not up yet may still tell, through its package, what it is busy with
  const startingPhase =
    report?.state === "starting" && report.phase && reason !== "stopped"
      ? {
          phase: report.phase,
          phaseProgress: report.progress !== undefined ? syncingPercent(report.progress, 100) : null
        }
      : {};
  return { error: describeError(error), ...(reason ? { reason } : {}), ...startingPhase };
}

export async function getNodeStatus(
  network: DashboardSupportedNetwork
): Promise<{ ec: ClientResult; cc: ClientResult }> {
  const [ecDnpNames, ccDnpNames] = await Promise.all([
    executionClientsGetByNetworks({ networks: [network] }),
    consensusClientsGetByNetworks({ networks: [network] })
  ]);
  const ecDnpName = ecDnpNames[network];
  const ccDnpName = ccDnpNames[network];

  // Ports come from each package's own declaration; the defaults apply to packages that declare none
  const ecRpcPort = toPort(getNodeDeclaration(ecDnpName, "execution")?.node.probe?.rpcPort);
  const ccApiPort = toPort(getNodeDeclaration(ccDnpName, "consensus")?.node.probe?.apiPort);

  const [ccRaw, ecRaw, ecReportRead] = await Promise.all([
    settle(fetchConsensus(network, ccApiPort)),
    settle(fetchExecution(network, ecRpcPort)),
    settle(getNodeStatusReport(ecDnpName, "execution", Date.now()))
  ]);
  const nowMs = Date.now();
  // The report only adds detail: without it the EC is still judged from its own JSON-RPC
  const ecReport = ecReportRead.ok ? ecReportRead.value : null;

  // The EC is judged against the CC's view of the chain, so the CC is evaluated first
  const ccEvaluation = ccRaw.ok ? evaluateConsensus(ccRaw.value, nowMs, progressTracker, `${network}:cc`) : null;
  const ccContext: ConsensusContext = ccEvaluation
    ? { reachable: true, atHead: ccEvaluation.atHead, secondsPerSlot: ccEvaluation.secondsPerSlot }
    : { reachable: false, atHead: false, secondsPerSlot: null };

  const [cc, ec] = await Promise.all([
    ccEvaluation ? ccEvaluation.data : toClientError(network, "consensus", ccDnpName, ccRaw.ok ? null : ccRaw.error),
    ecRaw.ok
      ? evaluateExecution(ecRaw.value, ecReport, ccContext, nowMs, progressTracker, `${network}:ec`)
      : toClientError(network, "execution", ecDnpName, ecRaw.error, ecReport)
  ]);
  return { ec, cc };
}

export async function nodeStatusGetByNetwork({ networks }: { networks: DashboardSupportedNetwork[] }) {
  const resultsByNetwork: NodeStatusByNetwork = {};
  await Promise.all(
    networks.map(async (network) => {
      resultsByNetwork[network] = await getNodeStatus(network);
    })
  );
  return resultsByNetwork;
}
