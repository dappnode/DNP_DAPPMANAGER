/**
 * What a node package declares about itself in the manifest `nodes` field, and the status report its
 * healthcheck prints. The package says what its own client is doing; the dappmanager decides whether the
 * node is synced, waiting on another node or stalled, and how long is left.
 */

/** Roles a node can hold. `execution` and `consensus` are the Ethereum-style pair, `node` a chain node with no pair */
export type NodeRole = "execution" | "consensus" | "node" | "validator";

/** How the dappmanager probes a node. Unknown kinds are listed without a status */
export type NodeProbeKind = "ethereum-execution" | "ethereum-beacon" | "status-report";

export type NodeProbe = {
  kind: NodeProbeKind | string;
  /** JSON-RPC port of an `ethereum-execution` node */
  rpcPort?: number;
  /** Engine API port of an `ethereum-execution` node */
  enginePort?: number;
  /** Beacon API port of an `ethereum-beacon` node */
  apiPort?: number;
  /** `status-report` only: age of the latest block after which a node reporting `synced` is shown as behind */
  maxHeadAgeSeconds?: number;
};

/** Where a node's status report comes from: its Docker healthcheck, or an HTTP path on the same service */
export type NodeReportSource = "healthcheck" | { http: { port: number; path: string } };

export type NodeDeclaration = {
  role: NodeRole | string;
  /** Network name. Set by each variant's manifest */
  network?: string;
  probe: NodeProbe;
  report?: NodeReportSource;
  /** `consensus` only: compose service that runs the validator client */
  validatorService?: string;
  /** Nodes this one needs */
  requires?: { network: string; role: NodeRole | string }[];
};

/** Manifest `nodes` field, keyed by compose service name */
export type NodesDeclaration = { [serviceName: string]: NodeDeclaration };

export type NodeReportState = "starting" | "syncing" | "synced" | "error";

/** Limits applied to a report before it is used: its strings come from the package and are not trusted */
export const nodeStatusReportLimits = Object.freeze({
  maxBytes: 2048,
  phaseLength: 60,
  issueLength: 120,
  maxIssues: 5,
  maxDetails: 8,
  detailLabelLength: 40,
  detailValueLength: 120
});

/** The JSON object a node's healthcheck prints as the last line of its output */
export type NodeStatusReport = {
  version: 1;
  /** The client's own view. `starting` covers everything before the node's API answers */
  state: NodeReportState;
  /** What the node is doing, e.g. "Downloading state" */
  phase?: string;
  /** Progress of the current phase, 0-100 */
  progress?: number;
  /** Latest block the node serves */
  height?: number;
  /** Timestamp of that block, in Unix seconds */
  headTime?: number;
  /** For a phase measured in blocks: the block that phase has reached */
  position?: number;
  /** Block the node is syncing towards, when the client knows it */
  target?: number;
  /** Unit of height, position and target. Defaults to blocks */
  unit?: string;
  peers?: number;
  /** True when the client has nothing to sync towards yet */
  awaitingTarget?: boolean;
  /** Work that continues after reaching the head, e.g. "Indexing transactions" */
  background?: string;
  /** Problems the client reports about itself */
  issues?: string[];
  /** Extra lines for the details tooltip, already formatted */
  details?: { label: string; value: string }[];
};
