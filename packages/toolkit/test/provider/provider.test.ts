import http from "http";
import { AddressInfo } from "net";
import { expect } from "chai";
import { isError } from "ethers";
import { AllRpcEndpointsFailedError, MultiUrlJsonRpcProvider, RpcEndpoint } from "../../src/provider.js";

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
  (method) => ({ result: method === "eth_syncing" ? false : block });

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

/** A port nothing listens on */
const DEAD_URL = "http://127.0.0.1:9";

function userCalls(server: StubServer): string[] {
  return server.calls.filter((method) => method !== "eth_syncing");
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
