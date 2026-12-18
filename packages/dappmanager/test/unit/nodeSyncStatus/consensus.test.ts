import "mocha";
import { expect } from "chai";
import { ConsensusRaw, evaluateConsensus, getSecondsPerSlot } from "../../../src/nodeSyncStatus/consensus.js";
import { ProgressTracker } from "../../../src/nodeSyncStatus/progressTracker.js";

const genesisTime = 1_600_000_000;
const secondsPerSlot = 12;
const wallSlot = 1_000_000;
const nowMs = (genesisTime + wallSlot * secondsPerSlot) * 1000;

function raw(syncing: Partial<ConsensusRaw["syncing"]>, overrides: Partial<ConsensusRaw> = {}): ConsensusRaw {
  return {
    name: "Teku",
    syncing: {
      is_syncing: false,
      head_slot: String(wallSlot),
      sync_distance: "0",
      is_optimistic: false,
      el_offline: false,
      ...syncing
    },
    peers: 50,
    clock: { genesisTime, secondsPerSlot },
    ...overrides
  };
}

describe("nodeSyncStatus > consensus", () => {
  it("is synced at the head, validated and with its EC online, and gives the slot length", () => {
    const result = evaluateConsensus(raw({}), nowMs, new ProgressTracker(), "cc");
    expect(result.data.state).to.equal("synced");
    expect(result.atHead).to.equal(true);
    expect(result.secondsPerSlot).to.equal(12);
  });

  it("waits for the EC while optimistic, still counting as at the head", () => {
    const result = evaluateConsensus(raw({ is_optimistic: true }), nowMs, new ProgressTracker(), "cc");
    expect(result.data.state).to.equal("waiting");
    expect(result.data.phase).to.equal("Waiting for the execution client to sync");
    expect(result.atHead).to.equal(true);
  });

  it("flags an offline EC", () => {
    const result = evaluateConsensus(raw({ el_offline: true }), nowMs, new ProgressTracker(), "cc");
    expect(result.data.state).to.equal("waiting");
    expect(result.data.issues).to.include("Execution client offline");
  });

  it("is not synced when is_syncing is false but the head is far behind the wall clock (Teku start-up, Nimbus stall)", () => {
    const result = evaluateConsensus(raw({ head_slot: String(wallSlot - 500) }), nowMs, new ProgressTracker(), "cc");
    expect(result.data.state).to.equal("syncing");
    expect(result.data.behind).to.deep.equal({ count: 500, unit: "slots", seconds: 6000 });
    expect(result.atHead).to.equal(false);
  });

  it("is synced within the slot tolerance even if is_syncing flickers", () => {
    const result = evaluateConsensus(
      raw({ is_syncing: true, head_slot: String(wallSlot - 1), sync_distance: "1" }),
      nowMs,
      new ProgressTracker(),
      "cc"
    );
    expect(result.data.state).to.equal("synced");
  });

  it("is stalled with no peers", () => {
    const result = evaluateConsensus(
      raw({ is_syncing: true, head_slot: String(wallSlot - 500) }, { peers: 0 }),
      nowMs,
      new ProgressTracker(),
      "cc"
    );
    expect(result.data.state).to.equal("stalled");
    expect(result.data.issues).to.include("No peers");
  });

  it("measures progress from the head first seen, and estimates the time left", () => {
    const tracker = new ProgressTracker();
    const start = wallSlot - 1000;
    evaluateConsensus(raw({ is_syncing: true, head_slot: String(start) }), nowMs, tracker, "cc");
    // Two minutes later: 10 more wall slots, 510 slots synced
    const later = nowMs + 120_000;
    const result = evaluateConsensus(raw({ is_syncing: true, head_slot: String(start + 510) }), later, tracker, "cc");
    expect(result.data.phaseProgress).to.equal(50);
    expect(result.data.etaSeconds).to.be.a("number").and.to.be.greaterThan(0);
  });

  it("falls back to sync_distance when the clock is unknown", () => {
    const result = evaluateConsensus(
      raw({ is_syncing: true, head_slot: "100", sync_distance: "40" }, { clock: null }),
      nowMs,
      new ProgressTracker(),
      "cc"
    );
    expect(result.data.state).to.equal("syncing");
    expect(result.data.behind).to.deep.equal({ count: 40, unit: "slots" });
    expect(result.data.phaseProgress).to.equal(null);
  });

  it("gives readable details, leaving out what the client does not report", () => {
    const result = evaluateConsensus(
      raw({ is_optimistic: undefined, el_offline: undefined }),
      nowMs,
      new ProgressTracker(),
      "cc"
    );
    expect(result.data.details).to.deep.equal([
      { label: "Head slot", value: "1,000,000" },
      { label: "Current slot", value: "1,000,000" },
      { label: "Slots behind", value: "0" },
      { label: "Reports syncing", value: "No" }
    ]);
  });

  describe("getSecondsPerSlot", () => {
    it("reads SLOT_DURATION_MS, which newer specs define instead of SECONDS_PER_SLOT", () => {
      expect(getSecondsPerSlot({ SLOT_DURATION_MS: "12000" })).to.equal(12);
      expect(getSecondsPerSlot({ SLOT_DURATION_MS: "5000", SECONDS_PER_SLOT: "12" })).to.equal(5);
    });

    it("falls back to SECONDS_PER_SLOT for older clients", () => {
      expect(getSecondsPerSlot({ SECONDS_PER_SLOT: "5" })).to.equal(5);
    });

    it("is null when the spec gives neither", () => {
      expect(getSecondsPerSlot({})).to.equal(null);
      expect(getSecondsPerSlot({ SLOT_DURATION_MS: "0" })).to.equal(null);
    });
  });
});
