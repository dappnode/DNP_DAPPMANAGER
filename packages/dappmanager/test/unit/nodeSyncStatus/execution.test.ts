import "mocha";
import { expect } from "chai";
import { NodeStatusReport } from "@dappnode/types";
import { ConsensusContext, evaluateExecution, ExecutionRaw } from "../../../src/nodeSyncStatus/execution.js";
import { ProgressTracker } from "../../../src/nodeSyncStatus/progressTracker.js";

const nowMs = 1_800_000_000_000;
const now = nowMs / 1000;
const hex = (n: number) => `0x${n.toString(16)}`;
const genesis = { number: 0, timestamp: 1_438_269_973 };

const ccAtHead: ConsensusContext = { reachable: true, atHead: true, secondsPerSlot: 12 };
const ccSyncing: ConsensusContext = { reachable: true, atHead: false, secondsPerSlot: 12 };
const ccUnreachable: ConsensusContext = { reachable: false, atHead: false, secondsPerSlot: null };

function raw(overrides: Partial<ExecutionRaw>): ExecutionRaw {
  return {
    name: "Geth",
    syncing: false,
    head: { number: 20_000_000, timestamp: now - 10 },
    peers: 40,
    ...overrides
  };
}

const report = (fields: Partial<NodeStatusReport>): NodeStatusReport => ({ version: 1, state: "syncing", ...fields });

const evaluate = (
  r: ExecutionRaw,
  cc: ConsensusContext,
  statusReport: NodeStatusReport | null = null,
  tracker = new ProgressTracker(),
  at = nowMs
) => evaluateExecution(r, statusReport, cc, at, tracker, "ec");

describe("nodeSyncStatus > execution", () => {
  describe("synced", () => {
    it("is synced with a recent latest block", () => {
      expect(evaluate(raw({}), ccAtHead).state).to.equal("synced");
    });

    it("is synced with a recent latest block when the CC is unreachable", () => {
      expect(evaluate(raw({}), ccUnreachable).state).to.equal("synced");
    });

    it("is synced at the head even if the client still reports syncing, with the package's background note", () => {
      const syncing = { currentBlock: hex(20_000_000), highestBlock: hex(20_000_000) };
      const result = evaluate(raw({ syncing }), ccAtHead, report({ background: "Indexing transactions" }));
      expect(result.state).to.equal("synced");
      expect(result.background).to.equal("Indexing transactions");
    });

    it("ignores a report that says synced when the latest block is old", () => {
      const stale = raw({ head: { number: 19_999_000, timestamp: now - 12_000 } });
      expect(evaluate(stale, ccAtHead, report({ state: "synced" })).state).to.equal("syncing");
    });
  });

  describe("without a status report", () => {
    it("catches up after downtime, measured by the age of the latest block", () => {
      const result = evaluate(raw({ head: { number: 19_999_000, timestamp: now - 12_000 } }), ccAtHead);
      expect(result.state).to.equal("syncing");
      expect(result.phase).to.equal("Catching up");
      expect(result.behind).to.deep.equal({ unit: "blocks", seconds: 12_000, count: 1000, approximate: true });
    });

    it("measures progress and the time left in chain time", () => {
      const tracker = new ProgressTracker();
      // 1000 s behind, then two minutes later 400 s behind: 720 s of chain time in 120 s
      evaluate(raw({ head: { number: 19_999_000, timestamp: now - 1000 } }), ccAtHead, null, tracker, nowMs);
      const later = nowMs + 120_000;
      const result = evaluate(
        raw({ head: { number: 19_999_060, timestamp: later / 1000 - 400 } }),
        ccAtHead,
        null,
        tracker,
        later
      );
      expect(result.phaseProgress).to.equal(Math.floor((720 / 1120) * 100));
      // The gap closes at 6 s of chain time per second, minus the 1 s per second the clock moves
      expect(result.etaSeconds).to.equal(80);
    });

    it("gives only the time behind when the slot length is unknown", () => {
      const cc = { ...ccAtHead, secondsPerSlot: null };
      const result = evaluate(raw({ head: { number: 19_999_000, timestamp: now - 12_000 } }), cc);
      expect(result.behind).to.deep.equal({ unit: "blocks", seconds: 12_000 });
    });

    it("gives no time behind while the latest block is still genesis", () => {
      const result = evaluate(raw({ head: genesis }), ccAtHead);
      expect(result.state).to.equal("syncing");
      expect(result.behind).to.equal(undefined);
    });

    it("waits for the CC when it is unreachable and the latest block is old", () => {
      const result = evaluate(raw({ head: genesis }), ccUnreachable);
      expect(result.state).to.equal("waiting");
      expect(result.phase).to.equal("Waiting for the consensus client");
    });

    it("waits for a CC that is still syncing", () => {
      const result = evaluate(raw({ head: { number: 19_000_000, timestamp: now - 9999 } }), ccSyncing);
      expect(result.state).to.equal("waiting");
      expect(result.phase).to.equal("Waiting for the consensus client to sync");
    });
  });

  describe("with a status report", () => {
    it("shows a phase measured as a percentage", () => {
      const result = evaluate(raw({ head: genesis }), ccAtHead, report({ phase: "Downloading state", progress: 43.7 }));
      expect(result.state).to.equal("syncing");
      expect(result.phase).to.equal("Downloading state");
      expect(result.phaseProgress).to.equal(43);
    });

    it("shows a phase that cannot be measured without a percentage", () => {
      const result = evaluate(raw({ head: genesis }), ccAtHead, report({ phase: "Healing state" }));
      expect(result.phase).to.equal("Healing state");
      expect(result.phaseProgress).to.equal(null);
    });

    it("keeps showing the package's phase while the CC is not at the head", () => {
      const result = evaluate(
        raw({ head: genesis }),
        ccSyncing,
        report({ phase: "Downloading snapshots", progress: 25 })
      );
      expect(result.state).to.equal("syncing");
      expect(result.phase).to.equal("Downloading snapshots");
    });

    it("computes blocks left for a phase measured in blocks", () => {
      const statusReport = report({ phase: "Executing blocks", position: 19_950_000, target: 20_000_000 });
      const result = evaluate(raw({ head: genesis }), ccAtHead, statusReport);
      expect(result.phase).to.equal("Executing blocks");
      expect(result.behind).to.deep.equal({ count: 50_000, unit: "blocks", seconds: 600_000 });
    });

    it("estimates the time left for a percentage from how fast it moves", () => {
      const tracker = new ProgressTracker();
      const head = raw({ head: genesis });
      evaluate(head, ccAtHead, report({ phase: "Downloading state", progress: 40 }), tracker, nowMs);
      const result = evaluate(
        head,
        ccAtHead,
        report({ phase: "Downloading state", progress: 46 }),
        tracker,
        nowMs + 60_000
      );
      // 6 points a minute with 54 points left
      expect(result.etaSeconds).to.equal(540);
    });

    it("waits for the CC when the client has nothing to sync towards", () => {
      const result = evaluate(raw({ head: genesis }), ccUnreachable, report({ awaitingTarget: true }));
      expect(result.state).to.equal("waiting");
      expect(result.phase).to.equal("Waiting for the consensus client");
    });

    it("is about to start when the client has no target yet but the CC is at the head", () => {
      const result = evaluate(raw({ head: genesis }), ccAtHead, report({ awaitingTarget: true }));
      expect(result.state).to.equal("syncing");
      expect(result.phase).to.equal("Starting to sync");
    });

    it("adds the package's issues to its own, without repeating them", () => {
      const statusReport = report({ phase: "Downloading state", issues: ["Low disk space", "No peers"] });
      const result = evaluate(raw({ head: genesis, peers: 0 }), ccAtHead, statusReport);
      expect(result.issues).to.deep.equal(["No peers", "Low disk space"]);
    });
  });

  describe("details", () => {
    it("are readable lines, never the raw eth_syncing object", () => {
      const syncing = {
        startingBlock: "0x0",
        currentBlock: hex(19_950_000),
        highestBlock: hex(20_000_000),
        stages: [{ name: "Execution", block: hex(19_950_000) }]
      };
      const statusReport = report({ phase: "Executing blocks", details: [{ label: "Stage", value: "Execution" }] });
      const result = evaluate(
        raw({ name: "reth", syncing, head: { number: 19_950_000, timestamp: now - 600 } }),
        ccAtHead,
        statusReport
      );
      expect(result.details).to.deep.equal([
        { label: "Latest block", value: "19,950,000, 10 min old" },
        { label: "Reports syncing", value: "Yes" },
        { label: "Sync position", value: "19,950,000 of 20,000,000" },
        { label: "Package status report", value: "Yes" },
        { label: "Stage", value: "Execution" }
      ]);
    });

    it("name the genesis block and say when the package sent no report", () => {
      const result = evaluate(raw({ head: genesis }), ccUnreachable);
      expect(result.details).to.deep.equal([
        { label: "Latest block", value: "Genesis" },
        { label: "Reports syncing", value: "No" },
        { label: "Package status report", value: "No" }
      ]);
    });
  });

  it("is stalled with no peers", () => {
    const result = evaluate(raw({ peers: 0, head: { number: 19_000_000, timestamp: now - 9999 } }), ccAtHead);
    expect(result.state).to.equal("stalled");
    expect(result.issues).to.include("No peers");
  });

  it("is stalled when the latest block does not move for five minutes", () => {
    const tracker = new ProgressTracker();
    const behind = raw({ head: { number: 19_000_000, timestamp: now - 9999 } });
    evaluate(behind, ccAtHead, null, tracker, nowMs);
    const result = evaluate(behind, ccAtHead, null, tracker, nowMs + 6 * 60_000);
    expect(result.state).to.equal("stalled");
  });

  it("is stalled when a phase measured in blocks does not move for five minutes", () => {
    const tracker = new ProgressTracker();
    const statusReport = report({ phase: "Executing blocks", position: 19_950_000, target: 20_000_000 });
    evaluate(raw({ head: genesis }), ccAtHead, statusReport, tracker, nowMs);
    const result = evaluate(raw({ head: genesis }), ccAtHead, statusReport, tracker, nowMs + 6 * 60_000);
    expect(result.state).to.equal("stalled");
    expect(result.phase).to.equal("Not making progress");
  });
});
