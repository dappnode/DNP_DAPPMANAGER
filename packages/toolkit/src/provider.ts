import { JsonRpcProvider, FetchRequest, isError } from "ethers";

/**
 * - local: the Dappnode's own full node, used only while it is synced
 * - user: a node added by the user, used only while it is a synced mainnet node
 * - remote: last resort, always tried
 */
export type RpcEndpointType = "local" | "user" | "remote";

export interface RpcEndpoint {
  url: string;
  /** Name used in logs and errors instead of the URL */
  label: string;
  type: RpcEndpointType;
  /** Beacon node paired with a local execution client, probed before it */
  beaconchainUrl?: string;
  /** Extra HTTP headers sent to this endpoint only */
  headers?: Record<string, string>;
}

/**
 * Log callback injected by the host application. The toolkit must not depend on
 * `@dappnode/logger`.
 */
export type RpcLog = (level: "info" | "warn", message: string) => void;

export interface MultiUrlJsonRpcProviderOptions {
  log?: RpcLog;
  /** Timeout of a JSON-RPC request to one endpoint */
  requestTimeoutMs?: number;
  /** Timeout of each health probe request */
  probeTimeoutMs?: number;
  /** How long the result of a local endpoint probe is reused */
  healthTtlMs?: number;
  /** How long the result of a user endpoint probe is reused */
  userHealthTtlMs?: number;
}

export interface RpcEndpointFailure {
  label: string;
  code: string;
  message: string;
}

export interface RpcEndpointHealth {
  url: string;
  label: string;
  type: RpcEndpointType;
  ok: boolean;
  error?: string;
}

/**
 * Thrown when no endpoint could answer a request. Its message names the
 * endpoints by label, never by URL, so it is safe to show to the user.
 */
export class AllRpcEndpointsFailedError extends Error {
  readonly method: string;
  readonly failures: RpcEndpointFailure[];

  constructor(method: string, failures: RpcEndpointFailure[], cause?: unknown) {
    super(
      `Could not reach any Ethereum endpoint (${method})` +
        failures.map((f) => `\n- ${f.label}: ${f.message} [${f.code}]`).join(""),
      { cause }
    );
    this.name = "AllRpcEndpointsFailedError";
    this.method = method;
    this.failures = failures;
  }
}

type Probe = { ok: true } | { ok: false; failure: RpcEndpointFailure };

type EndpointState = RpcEndpoint & {
  provider: JsonRpcProvider;
  /** Last probe result of a local or user endpoint */
  health?: { probe: Probe; checkedAt: number };
  /** Probe in flight, shared by concurrent requests */
  probing?: Promise<Probe>;
  /** Last logged state, to log transitions and not every request */
  status?: "ok" | "failing";
};

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
const DEFAULT_HEALTH_TTL_MS = 30_000;
// User endpoints are often metered third-party services: probe them sparingly
const DEFAULT_USER_HEALTH_TTL_MS = 5 * 60_000;
const MAINNET_CHAIN_ID = 1n;

/**
 * JSON-RPC provider that sends each request to the first usable endpoint of an
 * ordered list, falling back to the next one on failure.
 */
export class MultiUrlJsonRpcProvider extends JsonRpcProvider {
  private endpoints: EndpointState[];
  private readonly log: RpcLog;
  private readonly requestTimeoutMs: number;
  private readonly probeTimeoutMs: number;
  private readonly healthTtlMs: number;
  private readonly userHealthTtlMs: number;

  constructor(endpoints: RpcEndpoint[], options: MultiUrlJsonRpcProviderOptions = {}) {
    assertNotEmpty(endpoints);
    // The base provider is never used to send: every request goes through send()
    super(endpoints[0].url, "mainnet", { staticNetwork: true });

    this.log = options.log ?? (() => undefined);
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    this.healthTtlMs = options.healthTtlMs ?? DEFAULT_HEALTH_TTL_MS;
    this.userHealthTtlMs = options.userHealthTtlMs ?? DEFAULT_USER_HEALTH_TTL_MS;

    this.endpoints = endpoints.map((ep) => this.buildEndpoint(ep));
  }

  /**
   * Replaces the list of endpoints. Requests already in flight finish on the
   * previous list. Endpoints that did not change keep their probe result.
   */
  setEndpoints(endpoints: RpcEndpoint[]): void {
    assertNotEmpty(endpoints);
    const previous = new Map(this.endpoints.map((ep) => [endpointKey(ep), ep]));
    this.endpoints = endpoints.map((ep) => previous.get(endpointKey(ep)) ?? this.buildEndpoint(ep));
  }

  private buildEndpoint(ep: RpcEndpoint): EndpointState {
    return {
      url: ep.url,
      label: ep.label,
      type: ep.type,
      beaconchainUrl: ep.beaconchainUrl,
      headers: ep.headers,
      provider: buildJsonRpcProvider(ep.url, this.requestTimeoutMs, ep.headers)
    };
  }

  /**
   * Core hook: route every JSON-RPC call through the first usable endpoint.
   * A contract revert is an answer, not an endpoint failure, so it is thrown as is.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  override async send(method: string, params: Array<any>): Promise<any> {
    const failures: RpcEndpointFailure[] = [];
    let lastError: unknown;

    for (const ep of this.endpoints) {
      if (ep.type !== "remote") {
        const probe = await this.probe(ep);
        if (!probe.ok) {
          failures.push(probe.failure);
          continue;
        }
      }

      try {
        const result = await ep.provider.send(method, params);
        this.setStatus(ep, "ok");
        return result;
      } catch (err) {
        if (isContractRevert(err)) throw err;
        lastError = err;
        const failure = describeFailure(ep, err);
        failures.push(failure);
        // Probe again before the next request instead of trusting the cached result
        ep.health = undefined;
        this.setStatus(ep, "failing", `${method} failed: ${failure.message} [${failure.code}]`);
      }
    }

    throw new AllRpcEndpointsFailedError(method, failures, lastError);
  }

  /**
   * Checks every endpoint now, ignoring cached probe results.
   */
  async checkEndpoints(): Promise<RpcEndpointHealth[]> {
    return Promise.all(
      this.endpoints.map(async (ep): Promise<RpcEndpointHealth> => {
        const probe = ep.type === "remote" ? await this.probeReachable(ep) : await this.probe(ep, true);
        const health = { url: ep.url, label: ep.label, type: ep.type };
        return probe.ok
          ? { ...health, ok: true }
          : { ...health, ok: false, error: `${probe.failure.message} [${probe.failure.code}]` };
      })
    );
  }

  /**
   * Probe of a local or user endpoint, cached and shared by concurrent requests.
   */
  private probe(ep: EndpointState, force = false): Promise<Probe> {
    const ttl = ep.type === "user" ? this.userHealthTtlMs : this.healthTtlMs;
    const cached = ep.health;
    if (!force && cached && Date.now() - cached.checkedAt < ttl) return Promise.resolve(cached.probe);

    if (!ep.probing) {
      ep.probing = (ep.type === "user" ? this.probeMainnet(ep) : this.probeSynced(ep))
        .then((probe) => {
          ep.health = { probe, checkedAt: Date.now() };
          if (probe.ok) this.setStatus(ep, "ok");
          else this.setStatus(ep, "failing", `${probe.failure.message} [${probe.failure.code}]`);
          return probe;
        })
        .finally(() => {
          ep.probing = undefined;
        });
    }
    return ep.probing;
  }

  /**
   * A local endpoint is usable when its beacon node (if any) and its execution
   * client both report they are not syncing.
   */
  private async probeSynced(ep: EndpointState): Promise<Probe> {
    try {
      if (ep.beaconchainUrl) {
        const response = await fetch(`${ep.beaconchainUrl}/eth/v1/node/syncing`, {
          signal: AbortSignal.timeout(this.probeTimeoutMs)
        });
        if (!response.ok) throw new Error(`beacon node answered HTTP ${response.status}`);
        const data = await response.json();
        if (!data?.data) throw new Error("beacon node sent an invalid syncing response");
        if (data.data.is_syncing) return notSynced(ep, "beacon node is syncing");
      }

      const syncing = await withTimeout(ep.provider.send("eth_syncing", []), this.probeTimeoutMs);
      if (syncing !== false) return notSynced(ep, "execution client is syncing");
      return { ok: true };
    } catch (err) {
      return { ok: false, failure: describeFailure(ep, err) };
    }
  }

  /**
   * A user endpoint is usable when it is a synced Ethereum mainnet node. A node
   * of another chain would answer every call with empty data instead of failing.
   */
  private async probeMainnet(ep: EndpointState): Promise<Probe> {
    try {
      const failure = await findMainnetProblem(ep.provider, this.probeTimeoutMs);
      return failure ? { ok: false, failure: { label: ep.label, ...failure } } : { ok: true };
    } catch (err) {
      return { ok: false, failure: describeFailure(ep, err) };
    }
  }

  private async probeReachable(ep: EndpointState): Promise<Probe> {
    try {
      await withTimeout(ep.provider.send("web3_clientVersion", []), this.probeTimeoutMs);
      return { ok: true };
    } catch (err) {
      return { ok: false, failure: describeFailure(ep, err) };
    }
  }

  /**
   * Logs only when an endpoint changes state. A local endpoint that has never
   * worked is the normal case of a Dappnode without a mainnet node, so it is
   * reported once at info level.
   */
  private setStatus(ep: EndpointState, status: "ok" | "failing", reason?: string): void {
    const previous = ep.status;
    if (previous === status) return;
    ep.status = status;

    if (status === "failing") {
      const level = previous === undefined && ep.type === "local" ? "info" : "warn";
      this.log(level, `Ethereum endpoint "${ep.label}" is not usable: ${reason}`);
    } else if (previous === "failing") {
      this.log("info", `Ethereum endpoint "${ep.label}" is usable again`);
    }
  }
}

/**
 * Checks that a URL is a synced Ethereum mainnet JSON-RPC node, as required of
 * a user endpoint. Throws an error that names the node by `label`, not by URL.
 */
export async function assertMainnetRpc(
  url: string,
  label: string,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS
): Promise<void> {
  const provider = buildJsonRpcProvider(url, timeoutMs);
  try {
    const failure = await findMainnetProblem(provider, timeoutMs).catch((err) => describeFailure({ url, label }, err));
    if (failure) throw new Error(`${label}: ${failure.message} [${failure.code}]`);
  } finally {
    provider.destroy();
  }
}

async function findMainnetProblem(
  provider: JsonRpcProvider,
  timeoutMs: number
): Promise<Omit<RpcEndpointFailure, "label"> | undefined> {
  // Sent together so ethers batches them in one HTTP request
  const [chainId, syncing] = await withTimeout(
    Promise.all([provider.send("eth_chainId", []), provider.send("eth_syncing", [])]),
    timeoutMs
  );
  if (BigInt(chainId) !== MAINNET_CHAIN_ID)
    return { code: "WRONG_CHAIN", message: `not an Ethereum mainnet node (chain ID ${BigInt(chainId)})` };
  if (syncing !== false) return { code: "SYNCING", message: "node is syncing" };
  return undefined;
}

function buildJsonRpcProvider(url: string, timeoutMs: number, headers: Record<string, string> = {}): JsonRpcProvider {
  const fetchRequest = new FetchRequest(url);
  fetchRequest.timeout = timeoutMs;
  Object.entries(headers).forEach(([header, value]) => fetchRequest.setHeader(header, value));
  return new JsonRpcProvider(fetchRequest, "mainnet", { staticNetwork: true });
}

function assertNotEmpty(endpoints: RpcEndpoint[]): void {
  if (!endpoints || endpoints.length === 0) {
    throw new Error("MultiUrlJsonRpcProvider: at least one endpoint is required");
  }
}

/** Identity of an endpoint configuration */
function endpointKey(ep: RpcEndpoint): string {
  return JSON.stringify([ep.url, ep.label, ep.type, ep.beaconchainUrl, ep.headers]);
}

function notSynced(ep: EndpointState, message: string): Probe {
  return { ok: false, failure: { label: ep.label, code: "SYNCING", message } };
}

/**
 * ethers maps every JSON-RPC error of an eth_call to CALL_EXCEPTION, including
 * node-side failures. Only those carrying revert data or a revert message are
 * real contract answers.
 */
function isContractRevert(err: unknown): boolean {
  if (!isError(err, "CALL_EXCEPTION")) return false;
  if (err.data != null) return true;
  const rpcMessage = asRecord(asRecord(err.info)?.error)?.message;
  return typeof rpcMessage === "string" && /revert/i.test(rpcMessage);
}

/**
 * Reduces any error thrown while talking to an endpoint to a code and a
 * message that name the endpoint by its label, never by its URL.
 */
function describeFailure(ep: Pick<RpcEndpoint, "url" | "label" | "beaconchainUrl">, err: unknown): RpcEndpointFailure {
  const error = asRecord(err);
  const cause = asRecord(error?.cause);
  const info = asRecord(error?.info);
  // The JSON-RPC error sits in `info.error`, or in `error` when ethers could not classify it
  const rpcError = asRecord(info?.error) ?? asRecord(error?.error);

  // ethers errors and Node socket errors carry `code`; fetch() failures carry it in `cause`
  let code = "UNKNOWN";
  if (error?.name === "TimeoutError" || error?.name === "AbortError") code = "TIMEOUT";
  else if (typeof error?.code === "string") code = error.code;
  else if (typeof cause?.code === "string") code = cause.code;

  // `shortMessage` is the ethers message without the request dump appended to `message`
  let message =
    typeof error?.shortMessage === "string"
      ? error.shortMessage
      : typeof error?.message === "string"
        ? error.message
        : String(err);
  if (typeof cause?.message === "string" && cause.message !== message) message += `: ${cause.message}`;
  if (typeof info?.responseStatus === "string") message += ` (HTTP ${info.responseStatus})`;
  if (rpcError?.message !== undefined) message += ` (RPC error ${rpcError.code}: ${rpcError.message})`;

  for (const url of [ep.url, ep.beaconchainUrl]) {
    if (url) message = message.split(url).join(ep.label);
  }

  return { label: ep.label, code, message };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`no response after ${ms} ms`);
      error.name = "TimeoutError";
      reject(error);
    }, ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
