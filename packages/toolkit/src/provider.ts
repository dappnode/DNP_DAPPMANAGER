import { JsonRpcProvider, FetchRequest, isError } from "ethers";

export type RpcEndpointType = "local" | "remote";

export interface RpcEndpoint {
  url: string;
  /** Name used in logs and errors instead of the URL */
  label: string;
  /** "local" endpoints are only used while their sync probe passes */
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
}

export interface RpcEndpointFailure {
  label: string;
  code: string;
  message: string;
}

export interface RpcEndpointHealth {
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
  /** Last probe result of a local endpoint */
  health?: { probe: Probe; checkedAt: number };
  /** Probe in flight, shared by concurrent requests */
  probing?: Promise<Probe>;
  /** Last logged state, to log transitions and not every request */
  status?: "ok" | "failing";
};

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
const DEFAULT_HEALTH_TTL_MS = 30_000;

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

  constructor(endpoints: RpcEndpoint[], options: MultiUrlJsonRpcProviderOptions = {}) {
    if (!endpoints || endpoints.length === 0) {
      throw new Error("MultiUrlJsonRpcProvider: at least one endpoint is required");
    }
    // The base provider is never used to send: every request goes through send()
    super(endpoints[0].url, "mainnet", { staticNetwork: true });

    this.log = options.log ?? (() => undefined);
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    this.healthTtlMs = options.healthTtlMs ?? DEFAULT_HEALTH_TTL_MS;

    this.endpoints = endpoints.map((ep) => {
      const fetchRequest = new FetchRequest(ep.url);
      fetchRequest.timeout = this.requestTimeoutMs;
      Object.entries(ep.headers ?? {}).forEach(([header, value]) => {
        fetchRequest.setHeader(header, value);
      });
      return { ...ep, provider: new JsonRpcProvider(fetchRequest, "mainnet", { staticNetwork: true }) };
    });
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
      if (ep.type === "local") {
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
        const probe = ep.type === "local" ? await this.probe(ep, true) : await this.probeReachable(ep);
        return probe.ok
          ? { label: ep.label, type: ep.type, ok: true }
          : { label: ep.label, type: ep.type, ok: false, error: `${probe.failure.message} [${probe.failure.code}]` };
      })
    );
  }

  /**
   * Sync probe of a local endpoint, cached for `healthTtlMs`.
   */
  private probe(ep: EndpointState, force = false): Promise<Probe> {
    const cached = ep.health;
    if (!force && cached && Date.now() - cached.checkedAt < this.healthTtlMs) return Promise.resolve(cached.probe);

    if (!ep.probing) {
      ep.probing = this.probeSynced(ep)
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
function describeFailure(ep: EndpointState, err: unknown): RpcEndpointFailure {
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
