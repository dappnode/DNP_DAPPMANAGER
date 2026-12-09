import "mocha";
import { expect } from "chai";
import { ClientData, ClientError, NodeDeclaration, NodeStatusReport } from "@dappnode/types";
import { ProgressTracker } from "../../../src/nodeSyncStatus/progressTracker.js";
import {
  evaluateReportedNode,
  isReportedNodeSynced,
  ReportRead,
  Requirement
} from "../../../src/nodeSyncStatus/reportedNode.js";

const nowMs = 1_800_000_000_000;
const now = nowMs / 1000;
const minute = 60_000;

const bitcoin: NodeDeclaration = {
  role: "node",
  network: "bitcoin",
  probe: { kind: "status-report", maxHeadAgeSeconds: 7200 },
  report: "healthcheck"
};
const l1: Requirement = { label: "Ethereum execution client", status: "notReady" };

const report = (fields: Partial<NodeStatusReport>): NodeStatusReport => ({ version: 1, state: "syncing", ...fields });

function evaluate(
  read: ReportRead | NodeStatusReport,
  { requirements = [] as Requirement[], tracker = new ProgressTracker(), at = nowMs, node = bitcoin } = {}
) {
  return evaluateReportedNode({
    name: "bitcoin",
    node,
    read: "kind" in read ? read : { kind: "report", report: read },
    requirements,
    nowMs: at,
    tracker,
    trackerKey: "node"
  });
}

const data = (result: ReturnType<typeof evaluate>) => result as NonNullable<ClientData>;
const error = (result: ReturnType<typeof evaluate>) => result as ClientError;

describe("nodeSyncStatus > reportedNode", () => {
  describe("without a report", () => {
    it("is stopped when the container is not running", () => {
      expect(error(evaluate({ kind: "stopped" })).reason).to.equal("stopped");
    });

    it("is starting until the first report is out", () => {
      expect(error(evaluate({ kind: "pending" })).reason).to.equal("starting");
    });

    it("is unknown when the container runs but gives no report", () => {
      expect(error(evaluate({ kind: "none" })).reason).to.equal("unknown");
    });
  });

  describe("starting and error", () => {
    it("shows what a node whose API is not up yet is doing", () => {
      const result = error(evaluate(report({ state: "starting", phase: "Downloading snapshot", progress: 37.4 })));
      expect(result).to.include({ reason: "starting", phase: "Downloading snapshot", phaseProgress: 37 });
    });

    it("shows the first issue of a node that reports an error", () => {
      const result = error(evaluate(report({ state: "error", issues: ["Database is corrupted"] })));
      expect(result).to.deep.equal({ error: "Database is corrupted" });
    });
  });

  describe("synced", () => {
    it("is synced when the package says so and the latest block is recent", () => {
      const result = data(
        evaluate(
          report({ state: "synced", height: 900_000, headTime: now - 600, peers: 10, background: "Building indexes" })
        )
      );
      expect(result).to.include({
        state: "synced",
        isSynced: true,
        progress: 100,
        currentBlock: 900_000,
        peers: 10,
        background: "Building indexes"
      });
      expect(result.details).to.deep.include({ label: "Latest block", value: "900,000, 10 min old" });
    });

    it("is synced without a block time, on the package's word", () => {
      expect(data(evaluate(report({ state: "synced", height: 5 }))).state).to.equal("synced");
    });

    it("is behind when the package says synced but the latest block is older than the age it declares", () => {
      const result = data(evaluate(report({ state: "synced", height: 900_000, headTime: now - 3 * 3600 })));
      expect(result).to.include({ state: "syncing", phase: "Catching up" });
      expect(result.behind).to.deep.equal({ unit: "blocks", seconds: 3 * 3600 });
    });

    it("trusts the package when it declares no maximum age", () => {
      const node = { ...bitcoin, probe: { kind: "status-report" } };
      expect(isReportedNodeSynced(report({ state: "synced", headTime: now - 1e6 }), node, nowMs)).to.equal(true);
    });

    it("flags a required node that is not synced, without changing the verdict", () => {
      const result = data(evaluate(report({ state: "synced", headTime: now - 5 }), { requirements: [l1] }));
      expect(result.state).to.equal("synced");
      expect(result.issues).to.deep.equal(["Ethereum execution client is not synced"]);
    });

    it("leaves peers unknown when the node does not report them", () => {
      expect(data(evaluate(report({ state: "synced" }))).peers).to.equal(null);
    });
  });

  describe("phase measured in blocks", () => {
    const phase = "Downloading blocks";

    it("gives the blocks behind, progress from where it was first seen, and time left", () => {
      const tracker = new ProgressTracker();
      evaluate(report({ phase, position: 1000, target: 2000, peers: 8 }), { tracker });
      const result = data(
        evaluate(report({ phase, position: 1500, target: 2000, peers: 8 }), { tracker, at: nowMs + 2 * minute })
      );
      expect(result).to.include({ state: "syncing", phase, phaseProgress: 50 });
      expect(result.behind).to.deep.equal({ count: 500, unit: "blocks" });
      // 500 blocks in 120 s, 500 left
      expect(result.etaSeconds).to.equal(120);
    });

    it("discounts the growth of the chain from the time left", () => {
      const tracker = new ProgressTracker();
      evaluate(report({ phase, position: 1000, target: 2000 }), { tracker });
      const result = data(
        evaluate(report({ phase, position: 1600, target: 2120 }), { tracker, at: nowMs + 2 * minute })
      );
      // Gains 5 blocks/s while the chain adds 1 block/s, with 520 left
      expect(result.etaSeconds).to.equal(130);
    });

    it("is stalled when the position does not move for 5 minutes", () => {
      const tracker = new ProgressTracker();
      evaluate(report({ phase, position: 1000, target: 2000, peers: 8 }), { tracker });
      const result = data(
        evaluate(report({ phase, position: 1000, target: 2000, peers: 8 }), { tracker, at: nowMs + 6 * minute })
      );
      expect(result).to.include({ state: "stalled", phase: "Not making progress" });
    });

    it("uses the unit the package reports", () => {
      const result = data(evaluate(report({ phase, position: 10, target: 30, unit: "slots" })));
      expect(result.behind).to.deep.equal({ count: 20, unit: "slots" });
    });
  });

  describe("phase measured as a percentage, or only named", () => {
    it("shows the percentage and the blocks behind, and is never stalled", () => {
      const tracker = new ProgressTracker();
      const syncing = report({
        phase: "Downloading blocks",
        progress: 45.2,
        height: 400_000,
        target: 900_000,
        peers: 8
      });
      evaluate(syncing, { tracker });
      const result = data(evaluate(syncing, { tracker, at: nowMs + 10 * minute }));
      expect(result).to.include({ state: "syncing", phase: "Downloading blocks", phaseProgress: 45 });
      expect(result.behind).to.deep.equal({ count: 500_000, unit: "blocks" });
    });

    it("shows a phase with nothing to measure as the package names it", () => {
      const result = data(evaluate(report({ phase: "Downloading block headers", headTime: now - 900, peers: 3 })));
      expect(result).to.include({ state: "syncing", phase: "Downloading block headers", phaseProgress: null });
      expect(result.behind).to.deep.equal({ unit: "blocks", seconds: 900 });
    });
  });

  describe("no phase", () => {
    it("measures the catch-up by the time of the latest block closing on the clock", () => {
      const tracker = new ProgressTracker();
      evaluate(report({ height: 100, headTime: now - 3600, peers: 8 }), { tracker });
      // Two minutes later the latest block is 20 minutes newer
      const result = data(
        evaluate(report({ height: 200, headTime: now - 3600 + 1200, peers: 8 }), { tracker, at: nowMs + 2 * minute })
      );
      expect(result).to.include({ state: "syncing", phase: "Catching up" });
      // 2520 s behind, closing 9 s every second
      expect(result.etaSeconds).to.equal(280);
    });

    it("is syncing with nothing measured when the node gives no block time", () => {
      expect(data(evaluate(report({ height: 100 })))).to.include({ state: "syncing", phase: "Syncing" });
    });
  });

  describe("required nodes", () => {
    it("waits for a required node that is not ready when it has nothing of its own to show", () => {
      const result = data(evaluate(report({ awaitingTarget: true }), { requirements: [l1] }));
      expect(result).to.include({ state: "waiting", phase: "Waiting for the Ethereum execution client" });
    });

    it("keeps showing its own sync while a required node is not ready", () => {
      const result = data(
        evaluate(report({ phase: "Downloading blocks", position: 10, target: 30 }), { requirements: [l1] })
      );
      expect(result).to.include({ state: "syncing", phase: "Downloading blocks" });
      expect(result.issues).to.deep.equal(["Ethereum execution client is not synced"]);
    });

    it("does not blame a required node that is not installed here", () => {
      const missing: Requirement = { label: "Ethereum execution client", status: "missing" };
      const result = data(evaluate(report({ awaitingTarget: true }), { requirements: [missing] }));
      expect(result).to.include({ state: "syncing", phase: "Starting to sync" });
      expect(result.issues).to.equal(undefined);
      expect(result.details).to.deep.include({ label: "Ethereum execution client", value: "Not installed" });
    });
  });

  describe("peers and details", () => {
    it("is stalled without peers, whatever the phase", () => {
      const result = data(evaluate(report({ phase: "Downloading blocks", progress: 10, peers: 0 })));
      expect(result).to.include({ state: "stalled", phase: "No peers (Downloading blocks)" });
      expect(result.issues).to.deep.equal(["No peers"]);
    });

    it("lists its own lines first and drops lines of the report that repeat a label", () => {
      const details = [
        { label: "Latest block", value: "something else" },
        { label: "Pruned", value: "Yes" }
      ];
      const result = data(evaluate(report({ state: "synced", height: 7, headTime: now - 30, details })));
      expect(result.details).to.deep.equal([
        { label: "Latest block", value: "7, 30 s old" },
        { label: "Node reports", value: "Synced" },
        { label: "Pruned", value: "Yes" }
      ]);
    });
  });
});
