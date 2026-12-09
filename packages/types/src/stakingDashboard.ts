import { Network } from "./stakers.js";

export type DashboardSupportedNetwork =
  Network.Mainnet | Network.Gnosis | Network.Lukso | Network.Hoodi | Network.Sepolia;

/**
 * - synced: at the chain head and ready to validate
 * - syncing: making progress towards the head
 * - waiting: blocked on the other client (an EC with no CC driving it, a CC waiting for its EC)
 * - stalled: not at the head and not progressing, e.g. no peers
 */
export type ClientSyncState = "synced" | "syncing" | "waiting" | "stalled";

/** One line of the details behind a client's status, already formatted for display */
export type ClientDetail = { label: string; value: string };

export type ClientData = {
  name: string;
  state: ClientSyncState;
  /** Same as state === "synced", kept for older consumers of this API */
  isSynced: boolean;
  /** Execution block number, or consensus slot. 0 when the node does not give one */
  currentBlock: number;
  /** 0-100, kept for older consumers of this API: 100 when synced, 0 when unknown */
  progress: number;
  /** Null when the node does not report its peers, which only a node of another chain may do */
  peers: number | null;
  /** What the client is doing while not synced, e.g. "Downloading state" */
  phase?: string;
  /** Progress of the current phase, 0-99, or null when the client gives no way to measure it */
  phaseProgress?: number | null;
  /**
   * How far the client is behind the chain head, when known. `count` is left out when only the time is
   * known, and `approximate` marks a count estimated from that time.
   */
  behind?: { count?: number; unit: string; seconds?: number; approximate?: boolean };
  /** Estimated seconds until the current phase ends, when it can be estimated */
  etaSeconds?: number;
  /** Work still running after the client reached the head, e.g. "Indexing transactions" */
  background?: string;
  /** Problems worth flagging, e.g. "No peers" */
  issues?: string[];
  /** Values behind the status, for troubleshooting, in display order. Unknown values are left out */
  details?: ClientDetail[];
} | null;

/**
 * - starting: the container runs but its API does not answer yet (checkpoint or snapshot download, database opening)
 * - stopped: the container is not running
 * - unresponsive: the container runs but the API timed out, e.g. busy syncing
 * - unknown: the container runs but nothing tells what the node is doing, e.g. its package prints no status report
 */
export type ClientErrorReason = "starting" | "stopped" | "unresponsive" | "unknown";

export type ClientError = {
  /** Short description of what went wrong, e.g. "Connection refused" or "HTTP 503" */
  error: string;
  reason?: ClientErrorReason;
  /** What a client that does not answer yet reports it is doing, e.g. "Downloading snapshot" */
  phase?: string;
  /** Progress of that phase, 0-99, or null when it cannot be measured */
  phaseProgress?: number | null;
};

export type ClientResult = ClientData | ClientError;

export type NodeStatus = { ec: ClientResult; cc: ClientResult };

/**
 * A node of any chain that a package declares in its manifest `nodes` field with a `status-report` probe.
 * Its status comes from the report the package prints, judged with the same rules as the staking clients.
 */
export type PackageNodeStatus = {
  dnpName: string;
  serviceName: string;
  /** Network the package declares, e.g. "bitcoin". Null if it declares none */
  network: string | null;
  role: string;
  /** Unit of the node's height, e.g. "blocks" */
  unit: string;
  result: NonNullable<ClientResult>;
};

export type NetworkStatus = {
  nodeStatus: NodeStatus | undefined;
  clientsDnps?: {
    ecDnp: string | null;
    ccDnp: string | null;
  };
  validators?: {
    total: number;
    balance: number;
    attesting: number;
    beaconError?: Error;
    signerStatus: SignerStatus;
    pubKeys?: string[]; // Validator public keys used for beaconcha.in dynamic dashboard URLs
  };
  hasValidators: boolean; // Whether this network has validators
  beaconExplorer?: { url: string; name: string }; // Whether this network has a beacon explorer to redirect to for validator rewards
};

export type SignerStatus = {
  isInstalled: boolean;
  brainRunning: boolean;
};

export type NetworkStats = Partial<Record<DashboardSupportedNetwork, NetworkStatus>>;

export type NodeStatusByNetwork = Partial<Record<DashboardSupportedNetwork, NodeStatus>>;

export type ValidatorsNetworkData = {
  active: { validators: string[]; beaconError?: Error } | null;
  attesting: { validators: string[]; beaconError?: Error } | null;
  balances: { balances: Record<string, string>; beaconError?: Error } | null;
};

export type ValidatorsDataByNetwork = Partial<Record<DashboardSupportedNetwork, ValidatorsNetworkData>>;
