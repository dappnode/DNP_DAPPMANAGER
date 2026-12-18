import React from "react";
import { Link } from "react-router-dom";
import { OverlayTrigger, ProgressBar, Tooltip } from "react-bootstrap";
import { MdInfoOutline, MdWarningAmber } from "react-icons/md";
import {
  ClientData,
  ClientDetail,
  ClientError,
  ClientErrorReason,
  ClientResult,
  ClientSyncState
} from "@dappnode/types";
import { relativePath as packagesRelativePath } from "pages/packages";
import { isClientError } from "hooks/useNetworkStats";
import { capitalize } from "utils/strings";

type Data = NonNullable<ClientData>;

const stateBadges: Record<ClientSyncState, { label: string; className: string }> = {
  synced: { label: "Synced", className: "synced" },
  syncing: { label: "Syncing", className: "syncing" },
  waiting: { label: "Waiting", className: "waiting" },
  stalled: { label: "Stalled", className: "stalled" }
};

const errorBadges: Record<ClientErrorReason, { label: string; className: string; explanation: string }> = {
  starting: {
    label: "Starting",
    className: "waiting",
    explanation:
      "The client is running but its API is not answering yet. It may be downloading a checkpoint or snapshot, or opening its database: this can take from minutes to hours."
  },
  stopped: { label: "Stopped", className: "offline", explanation: "The client's container is not running." },
  unresponsive: {
    label: "Not responding",
    className: "syncing",
    explanation: "The client is running but did not answer in time, often because it is busy syncing."
  },
  unknown: {
    label: "Unknown",
    className: "waiting",
    explanation: "The node is running, but its package gives no status to show."
  }
};

/** "45 s", "12 min", "3 h 5 min", "2 d 4 h" */
export function formatDuration(totalSeconds: number): string {
  const seconds = Math.max(0, Math.round(totalSeconds));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ${minutes % 60} min`;
  return `${Math.floor(hours / 24)} d ${hours % 24} h`;
}

/** One line on what a client that is not synced is doing: phase, progress, distance and time left */
export function describeSync(data: Data): string {
  const parts: string[] = [];
  if (data.phase) parts.push(data.phase);
  if (typeof data.phaseProgress === "number") parts.push(`${data.phaseProgress}%`);
  if (data.behind) {
    const { count, unit, seconds, approximate } = data.behind;
    if (count !== undefined) {
      const duration = seconds !== undefined ? ` (${formatDuration(seconds)})` : "";
      parts.push(`${approximate ? "about " : ""}${count.toLocaleString("en-US")} ${unit} behind${duration}`);
    } else if (seconds !== undefined) {
      parts.push(`${formatDuration(seconds)} behind`);
    }
  }
  if (data.etaSeconds !== undefined) parts.push(`about ${formatDuration(data.etaSeconds)} left`);
  return parts.join(" · ");
}

const DetailsTable = ({ details }: { details: ClientDetail[] }) => (
  <table className="sync-details-table">
    <tbody>
      {details.map(({ label, value }) => (
        <tr key={label}>
          <th>{label}</th>
          <td>{value}</td>
        </tr>
      ))}
    </tbody>
  </table>
);

const ClientName = ({
  dnpName,
  result,
  fallbackName
}: {
  dnpName: string | null;
  result: ClientResult | null;
  fallbackName?: string;
}) => {
  const name =
    result && !isClientError(result) && result.name
      ? capitalize(result.name)
      : fallbackName
        ? capitalize(fallbackName)
        : dnpName
          ? capitalize(dnpName.split(".")[0].split("-")[0] ?? "-")
          : "-";
  return dnpName ? <Link to={`/${packagesRelativePath}/${dnpName}/info`}>{name}</Link> : <>{name}</>;
};

const ErrorBadge = ({ id, error }: { id: string; error: ClientError }) => {
  const badge = error.reason ? errorBadges[error.reason] : null;
  return (
    <OverlayTrigger
      overlay={
        <Tooltip id={id} className="sync-details">
          {badge && <div>{badge.explanation}</div>}
          <div className="sync-error-message">{error.error}</div>
        </Tooltip>
      }
      placement="top"
    >
      <div className="status-stack">
        <div>
          <MdInfoOutline className="tooltip-icon" />
        </div>
        <div className={`badge-status ${badge?.className ?? "offline"}`}>{badge?.label ?? "Error"}</div>
      </div>
    </OverlayTrigger>
  );
};

const SyncBadge = ({ id, data, positionLabel }: { id: string; data: Data; positionLabel: string | null }) => {
  const badge = stateBadges[data.state] ?? stateBadges[data.isSynced ? "synced" : "syncing"];
  const content = (
    <div className="status-stack">
      <div>{positionLabel ? `${positionLabel} ${data.currentBlock.toLocaleString("en-US")}` : <>&nbsp;</>}</div>
      <div className={`badge-status ${badge.className}`}>{badge.label}</div>
    </div>
  );
  // Details from an older API version were a record of raw values: those are not shown
  const details = Array.isArray(data.details) ? data.details : [];
  if (details.length === 0) return content;
  return (
    <OverlayTrigger
      overlay={
        <Tooltip id={id} className="sync-details">
          <DetailsTable details={details} />
        </Tooltip>
      }
      placement="top"
    >
      {content}
    </OverlayTrigger>
  );
};

/** A measured bar, or a moving bar when there is nothing to measure */
const PhaseProgressBar = ({ progress }: { progress: number | null | undefined }) =>
  typeof progress === "number" ? (
    <ProgressBar animated now={progress} />
  ) : (
    <ProgressBar animated striped now={100} className="indeterminate" />
  );

/** Progress of a client that is not synced */
const SyncProgress = ({ data }: { data: Data }) =>
  data.state === "syncing" ? <PhaseProgressBar progress={data.phaseProgress} /> : null;

/** What a client whose API does not answer yet says it is doing, e.g. downloading a snapshot before it starts */
const StartingPhase = ({ error }: { error: ClientError }) => {
  if (!error.phase) return null;
  const percent = typeof error.phaseProgress === "number" ? ` · ${error.phaseProgress}%` : "";
  return (
    <>
      <div className="client-sync-phase">
        {error.phase}
        {percent}
      </div>
      <PhaseProgressBar progress={error.phaseProgress} />
    </>
  );
};

/**
 * One client row: name, peers, position and state, then what it is doing while not synced, work still
 * running after it synced, and problems worth flagging.
 */
export const ClientSyncStatus = ({
  id,
  label,
  positionLabel,
  dnpName,
  fallbackName,
  result
}: {
  /** Unique on the page: it names the tooltips of this row */
  id: string;
  label: string;
  /** Name of the node's position, e.g. "BLOCK" or "SLOT". Null if the node gives none */
  positionLabel: string | null;
  dnpName: string | null;
  /** Name to show while the node gives none itself. Defaults to the first word of the package name */
  fallbackName?: string;
  result: ClientResult | null;
}) => {
  const data = result && !isClientError(result) ? result : null;
  const error = result && isClientError(result) ? result : null;

  return (
    <div className="client-sync-status">
      <div className="status-client-row">
        <div className="network-stat-col">
          <div>{label}</div>
          <span>{result ? <ClientName dnpName={dnpName} result={result} fallbackName={fallbackName} /> : "-"}</span>
        </div>
        <div className="status-client-details">
          {data ? (
            <div className="network-stat-col">
              <div>PEERS</div>
              <span>{data.peers ?? "-"}</span>
            </div>
          ) : (
            <div />
          )}
          <div className="network-stat-col status-col">
            {!result ? (
              <div className="status-stack">
                <div>&nbsp;</div>
                <div className="badge-status waiting">Not installed</div>
              </div>
            ) : error ? (
              <ErrorBadge id={`${id}-error`} error={error} />
            ) : data ? (
              <SyncBadge id={`${id}-details`} data={data} positionLabel={positionLabel} />
            ) : null}
          </div>
        </div>
      </div>

      {data && data.state !== "synced" && describeSync(data) && (
        <div className="client-sync-phase">{describeSync(data)}</div>
      )}
      {data && <SyncProgress data={data} />}
      {error && <StartingPhase error={error} />}
      {data?.state === "synced" && data.background && (
        <div className="client-sync-background">{data.background} in the background</div>
      )}
      {data?.issues && data.issues.length > 0 && (
        <div className="client-sync-issues">
          {data.issues.map((issue) => (
            <span key={issue} className="client-sync-issue">
              <MdWarningAmber /> {issue}
            </span>
          ))}
        </div>
      )}
    </div>
  );
};

/**
 * Whether the node can validate: both clients synced. Otherwise the first reason it cannot, so a staker
 * sees at once what to wait for.
 */
export function getReadiness(ec: ClientResult | null, cc: ClientResult | null): { ready: boolean; reason: string } {
  const describe = (layer: string, result: ClientResult | null): string | null => {
    if (!result) return `${layer} client not installed`;
    if (isClientError(result)) {
      return `${layer} client ${result.reason ? errorBadges[result.reason].label.toLowerCase() : "unreachable"}`;
    }
    if (result.state === "synced" || (!result.state && result.isSynced)) return null;
    const phase = result.phase ? result.phase.charAt(0).toLowerCase() + result.phase.slice(1) : "syncing";
    return result.state === "stalled" ? `${layer} client stalled: ${phase}` : `${layer} client ${phase}`;
  };
  const ccReason = describe("Consensus", cc);
  const ecReason = describe("Execution", ec);
  // A CC waiting for its EC is not the cause: the EC's own state is more useful
  const ccWaitsForEc = cc !== null && !isClientError(cc) && cc.state === "waiting";
  const reason = (ccWaitsForEc ? ecReason : null) ?? ccReason ?? ecReason;
  return reason ? { ready: false, reason } : { ready: true, reason: "Ready to validate" };
}
