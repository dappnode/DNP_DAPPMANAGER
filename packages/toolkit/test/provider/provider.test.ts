import http from "http";
import { AddressInfo } from "net";
import { expect } from "chai";
import { isError } from "ethers";
import {
  AllRpcEndpointsFailedError,
  MultiUrlJsonRpcProvider,
  RpcEndpoint,
  assertMainnetRpc
} from "../../src/provider.js";

type RpcReply = { result: unknown } | { error: { code: number; message: string; data?: string } };
type RpcHandler = (method: string) => RpcReply | "hang";

interface StubServer {
  url: string;
  /** Methods received, in order */
  calls: string[];
  headers: http.IncomingHttpHeaders[];
  close: () => Promise<void>;
}

const servers: StubServer[] = [];

async function listen(handler: http.RequestListener): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })
  };
}

/** JSON-RPC server answering single and batched requests */
async function rpcServer(handler: RpcHandler): Promise<StubServer> {
  const calls: string[] = [];
  const headers: http.IncomingHttpHeaders[] = [];
  const { url, close } = await listen((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      headers.push(req.headers);
      const parsed = JSON.parse(body);
      const payloads: { id: number; method: string }[] = Array.isArray(parsed) ? parsed : [parsed];
      const replies = [];
      for (const payload of payloads) {
        calls.push(payload.method);
        const reply = handler(payload.method);
        if (reply === "hang") return;
        replies.push({ jsonrpc: "2.0", id: payload.id, ...reply });
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(Array.isArray(parsed) ? replies : replies[0]));
    });
  });
  const stub = { url, calls, headers, close };
  servers.push(stub);
  return stub;
}

async function beaconServer(isSyncing: boolean): Promise<StubServer> {
  const calls: string[] = [];
  const { url, close } = await listen((req, res) => {
    calls.push(req.url ?? "");
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ data: { is_syncing: isSyncing } }));
  });
  const stub = { url, calls, headers: [], close };
  servers.push(stub);
  return stub;
}

/** Synced node answering eth_blockNumber with the given block */
const syncedNode =
  (block: string): RpcHandler =>
  (method) => ({ result: method === "eth_syncing" ? false : method === "eth_chainId" ? "0x1" : block });

const local = (url: string, beaconchainUrl?: string): RpcEndpoint => ({
  url,
  beaconchainUrl,
  label: "Local node",
  type: "local"
});
const remote = (url: string, headers?: Record<string, string>): RpcEndpoint => ({
  url,
  label: "Dappnode fallback",
  type: "remote",
  headers
});

const user = (url: string): RpcEndpoint => ({ url, label: "Custom node (stub)", type: "user" });

/** Synced node of another chain: answers calls instead of failing */
const gnosisNode: RpcHandler = (method) => ({
  result: method === "eth_syncing" ? false : method === "eth_chainId" ? "0x64" : "0x"
});

/** A port nothing listens on */
const DEAD_URL = "http://127.0.0.1:9";

function userCalls(server: StubServer): string[] {
  return server.calls.filter((method) => method !== "eth_syncing" && method !== "eth_chainId");
}

describe("MultiUrlJsonRpcProvider", function () {
  this.timeout(10_000);

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => server.close()));
  });

  it("uses the local endpoint when its beacon node and execution client are synced", async () => {
    const beacon = await beaconServer(false);
    const localRpc = await rpcServer(syncedNode("0x1"));
    const remoteRpc = await rpcServer(syncedNode("0x2"));
    const provider = new MultiUrlJsonRpcProvider([local(localRpc.url, beacon.url), remote(remoteRpc.url)]);

    expect(await provider.send("eth_blockNumber", [])).to.equal("0x1");
    expect(remoteRpc.calls).to.deep.equal([]);
  });

  it("falls back when the beacon node is syncing, without querying the local execution client", async () => {
    const beacon = await beaconServer(true);
    const localRpc = await rpcServer(syncedNode("0x1"));
    const remoteRpc = await rpcServer(syncedNode("0x2"));
    const provider = new MultiUrlJsonRpcProvider([local(localRpc.url, beacon.url), remote(remoteRpc.url)]);

    expect(await provider.send("eth_blockNumber", [])).to.equal("0x2");
    expect(localRpc.calls).to.deep.equal([]);
  });

  it("falls back when the local execution client is syncing", async () => {
    const localRpc = await rpcServer((method) => ({
      result: method === "eth_syncing" ? { currentBlock: "0x1" } : "0x1"
    }));
    const remoteRpc = await rpcServer(syncedNode("0x2"));
    const provider = new MultiUrlJsonRpcProvider([local(localRpc.url), remote(remoteRpc.url)]);

    expect(await provider.send("eth_blockNumber", [])).to.equal("0x2");
    expect(userCalls(localRpc)).to.deep.equal([]);
  });

  it("probes the local endpoint once for many requests", async () => {
    const beacon = await beaconServer(false);
    const localRpc = await rpcServer(syncedNode("0x1"));
    const provider = new MultiUrlJsonRpcProvider([local(localRpc.url, beacon.url), remote(DEAD_URL)]);

    await Promise.all([1, 2, 3].map(() => provider.send("eth_blockNumber", [])));
    await provider.send("eth_blockNumber", []);

    expect(beacon.calls).to.have.length(1);
    expect(localRpc.calls.filter((method) => method === "eth_syncing")).to.have.length(1);
    expect(userCalls(localRpc)).to.have.length(4);
  });

  it("probes again once the cached result expires", async () => {
    const beacon = await beaconServer(false);
    const localRpc = await rpcServer(syncedNode("0x1"));
    const provider = new MultiUrlJsonRpcProvider([local(localRpc.url, beacon.url), remote(DEAD_URL)], {
      healthTtlMs: 0
    });

    await provider.send("eth_blockNumber", []);
    await provider.send("eth_blockNumber", []);

    expect(beacon.calls).to.have.length(2);
  });

  it("logs an unusable endpoint once, not on every request", async () => {
    const remoteRpc = await rpcServer(syncedNode("0x2"));
    const logged: string[] = [];
    const provider = new MultiUrlJsonRpcProvider([local(DEAD_URL), remote(remoteRpc.url)], {
      healthTtlMs: 0,
      log: (level, message) => logged.push(`${level}: ${message}`)
    });

    for (let i = 0; i < 3; i++) expect(await provider.send("eth_blockNumber", [])).to.equal("0x2");

    expect(logged).to.have.length(1);
    expect(logged[0]).to.match(/^info: Ethereum endpoint "Local node" is not usable: .*\[ECONNREFUSED\]$/);
    expect(logged[0]).to.not.include(DEAD_URL);
  });

  it("logs when an endpoint that worked starts failing and when it recovers", async () => {
    let healthy = true;
    const localRpc = await rpcServer((method) =>
      healthy ? syncedNode("0x1")(method) : { error: { code: -32000, message: "database closed" } }
    );
    const remoteRpc = await rpcServer(syncedNode("0x2"));
    const logged: string[] = [];
    const provider = new MultiUrlJsonRpcProvider([local(localRpc.url), remote(remoteRpc.url)], {
      healthTtlMs: 0,
      log: (level, message) => logged.push(`${level}: ${message}`)
    });

    expect(await provider.send("eth_blockNumber", [])).to.equal("0x1");
    healthy = false;
    expect(await provider.send("eth_blockNumber", [])).to.equal("0x2");
    healthy = true;
    expect(await provider.send("eth_blockNumber", [])).to.equal("0x1");

    expect(logged).to.have.length(2);
    expect(logged[0]).to.match(/^warn: Ethereum endpoint "Local node" is not usable: .*database closed/);
    expect(logged[1]).to.equal('info: Ethereum endpoint "Local node" is usable again');
  });

  it("does not fall back on a contract revert and keeps the ethers error", async () => {
    const localRpc = await rpcServer((method) =>
      method === "eth_syncing"
        ? { result: false }
        : { error: { code: 3, message: "execution reverted", data: "0x08c379a0" } }
    );
    const remoteRpc = await rpcServer(syncedNode("0x2"));
    const provider = new MultiUrlJsonRpcProvider([local(localRpc.url), remote(remoteRpc.url)]);

    const error = await provider
      .send("eth_call", [{ to: "0x0000000000000000000000000000000000000001" }, "latest"])
      .then(
        () => undefined,
        (e) => e
      );

    expect(isError(error, "CALL_EXCEPTION")).to.equal(true);
    expect(remoteRpc.calls).to.deep.equal([]);
  });

  it("falls back on an eth_call error that is not a revert", async () => {
    const localRpc = await rpcServer((method) =>
      method === "eth_syncing" ? { result: false } : { error: { code: -32000, message: "missing trie node" } }
    );
    const remoteRpc = await rpcServer(syncedNode("0x2"));
    const provider = new MultiUrlJsonRpcProvider([local(localRpc.url), remote(remoteRpc.url)]);

    const result = await provider.send("eth_call", [{ to: "0x0000000000000000000000000000000000000001" }, "latest"]);

    expect(result).to.equal("0x2");
  });

  it("falls back when an endpoint does not answer in time", async () => {
    const localRpc = await rpcServer((method) => (method === "eth_syncing" ? { result: false } : "hang"));
    const remoteRpc = await rpcServer(syncedNode("0x2"));
    const provider = new MultiUrlJsonRpcProvider([local(localRpc.url), remote(remoteRpc.url)], {
      requestTimeoutMs: 200
    });

    expect(await provider.send("eth_blockNumber", [])).to.equal("0x2");
  });

  it("names endpoints by label, never by URL, when all fail", async () => {
    const remoteRpc = await rpcServer(() => ({ error: { code: -32005, message: "rate limited" } }));
    const provider = new MultiUrlJsonRpcProvider([local(DEAD_URL), remote(remoteRpc.url)]);

    const error = await provider.send("eth_blockNumber", []).then(
      () => undefined,
      (e) => e
    );

    expect(error).to.be.instanceOf(AllRpcEndpointsFailedError);
    const failed = error as AllRpcEndpointsFailedError;
    expect(failed.message.split("\n")[0]).to.equal("Could not reach any Ethereum endpoint (eth_blockNumber)");
    expect(failed.failures.map((failure) => failure.label)).to.deep.equal(["Local node", "Dappnode fallback"]);
    expect(failed.failures[0].code).to.equal("ECONNREFUSED");
    expect(failed.failures[1].message).to.include("RPC error -32005: rate limited");
    expect(failed.message).to.not.include(DEAD_URL);
    expect(failed.message).to.not.include(remoteRpc.url);
  });

  it("sends an endpoint's headers to that endpoint only", async () => {
    let localHealthy = true;
    const localRpc = await rpcServer((method) =>
      localHealthy ? syncedNode("0x1")(method) : { error: { code: -32000, message: "down" } }
    );
    const remoteRpc = await rpcServer(syncedNode("0x2"));
    const provider = new MultiUrlJsonRpcProvider(
      [local(localRpc.url), remote(remoteRpc.url, { "x-dappmanager-version": "1.2.3" })],
      { healthTtlMs: 0 }
    );

    await provider.send("eth_blockNumber", []);
    localHealthy = false;
    await provider.send("eth_blockNumber", []);

    expect(localRpc.headers.every((headers) => headers["x-dappmanager-version"] === undefined)).to.equal(true);
    expect(remoteRpc.headers.map((headers) => headers["x-dappmanager-version"])).to.deep.equal(["1.2.3"]);
  });

  it("reports the state of every endpoint", async () => {
    const remoteRpc = await rpcServer(() => ({ result: "Geth/v1" }));
    const provider = new MultiUrlJsonRpcProvider([local(DEAD_URL), remote(remoteRpc.url)]);

    const health = await provider.checkEndpoints();

    expect(health.map(({ label, ok }) => ({ label, ok }))).to.deep.equal([
      { label: "Local node", ok: false },
      { label: "Dappnode fallback", ok: true }
    ]);
    expect(health[0].error).to.include("ECONNREFUSED");
  });
});

describe("MultiUrlJsonRpcProvider user endpoints", function () {
  this.timeout(10_000);

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => server.close()));
  });

  it("tries a user endpoint after the local one and before the remote one", async () => {
    const userRpc = await rpcServer(syncedNode("0x3"));
    const remoteRpc = await rpcServer(syncedNode("0x2"));
    const provider = new MultiUrlJsonRpcProvider([local(DEAD_URL), user(userRpc.url), remote(remoteRpc.url)]);

    expect(await provider.send("eth_blockNumber", [])).to.equal("0x3");
    expect(remoteRpc.calls).to.deep.equal([]);
  });

  it("skips a user endpoint of another chain instead of trusting its answers", async () => {
    const userRpc = await rpcServer(gnosisNode);
    const remoteRpc = await rpcServer(syncedNode("0x2"));
    const provider = new MultiUrlJsonRpcProvider([user(userRpc.url), remote(remoteRpc.url)]);

    expect(await provider.send("eth_blockNumber", [])).to.equal("0x2");
    expect(userCalls(userRpc)).to.deep.equal([]);
  });

  it("skips a user endpoint that is syncing", async () => {
    const userRpc = await rpcServer((method) => ({
      result: method === "eth_syncing" ? { currentBlock: "0x1" } : method === "eth_chainId" ? "0x1" : "0x3"
    }));
    const remoteRpc = await rpcServer(syncedNode("0x2"));
    const provider = new MultiUrlJsonRpcProvider([user(userRpc.url), remote(remoteRpc.url)]);

    expect(await provider.send("eth_blockNumber", [])).to.equal("0x2");
  });

  it("checks a user endpoint once for many requests", async () => {
    const userRpc = await rpcServer(syncedNode("0x3"));
    const provider = new MultiUrlJsonRpcProvider([user(userRpc.url), remote(DEAD_URL)]);

    for (let i = 0; i < 3; i++) await provider.send("eth_blockNumber", []);

    expect(userRpc.calls.filter((method) => method === "eth_chainId")).to.have.length(1);
    expect(userCalls(userRpc)).to.have.length(3);
  });

  it("applies a new list of endpoints without rebuilding the provider", async () => {
    const userRpc = await rpcServer(syncedNode("0x3"));
    const remoteRpc = await rpcServer(syncedNode("0x2"));
    const provider = new MultiUrlJsonRpcProvider([remote(remoteRpc.url)]);

    expect(await provider.send("eth_blockNumber", [])).to.equal("0x2");
    provider.setEndpoints([user(userRpc.url), remote(remoteRpc.url)]);
    expect(await provider.send("eth_blockNumber", [])).to.equal("0x3");
    provider.setEndpoints([remote(remoteRpc.url)]);
    expect(await provider.send("eth_blockNumber", [])).to.equal("0x2");
  });

  it("reports a user endpoint by its URL in the health check, for the caller to match", async () => {
    const userRpc = await rpcServer(gnosisNode);
    const remoteRpc = await rpcServer(syncedNode("0x2"));
    const provider = new MultiUrlJsonRpcProvider([user(userRpc.url), remote(remoteRpc.url)]);

    const [userHealth] = await provider.checkEndpoints();

    expect(userHealth.url).to.equal(userRpc.url);
    expect(userHealth.ok).to.equal(false);
    expect(userHealth.error).to.equal("not an Ethereum mainnet node (chain ID 100) [WRONG_CHAIN]");
  });
});

describe("assertMainnetRpc", function () {
  this.timeout(10_000);

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => server.close()));
  });

  const rejection = (url: string): Promise<string> =>
    assertMainnetRpc(url, "Custom node (stub)", 500).then(
      () => "",
      (e: Error) => e.message
    );

  it("accepts a synced mainnet node", async () => {
    const rpc = await rpcServer(syncedNode("0x1"));
    expect(await rejection(rpc.url)).to.equal("");
  });

  it("rejects a node of another chain", async () => {
    const rpc = await rpcServer(gnosisNode);
    expect(await rejection(rpc.url)).to.equal(
      "Custom node (stub): not an Ethereum mainnet node (chain ID 100) [WRONG_CHAIN]"
    );
  });

  it("rejects a syncing node", async () => {
    const rpc = await rpcServer((method) => ({ result: method === "eth_chainId" ? "0x1" : true }));
    expect(await rejection(rpc.url)).to.equal("Custom node (stub): node is syncing [SYNCING]");
  });

  it("rejects an unreachable node without revealing its URL", async () => {
    const message = await rejection(`${DEAD_URL}/v3/my-api-key`);
    expect(message).to.match(/^Custom node \(stub\): .*\[ECONNREFUSED\]$/);
    expect(message).to.not.include("my-api-key");
  });

  it("rejects a node that does not answer in time", async () => {
    const rpc = await rpcServer(() => "hang");
    expect(await rejection(rpc.url)).to.match(/\[TIMEOUT\]$/);
  });
});
