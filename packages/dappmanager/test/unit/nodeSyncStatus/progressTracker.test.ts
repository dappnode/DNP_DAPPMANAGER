import "mocha";
import { expect } from "chai";
import { ProgressTracker } from "../../../src/nodeSyncStatus/progressTracker.js";

describe("nodeSyncStatus > progressTracker", () => {
  it("keeps the first value of a phase as the baseline and measures the rate after a minute", () => {
    const tracker = new ProgressTracker();
    expect(tracker.observe("k", "phase", 100, 0)).to.deep.equal({
      baseline: 100,
      ratePerSecond: null,
      isStalled: false
    });
    const observation = tracker.observe("k", "phase", 160, 60_000);
    expect(observation.baseline).to.equal(100);
    expect(observation.ratePerSecond).to.equal(1);
  });

  it("starts over when the phase changes", () => {
    const tracker = new ProgressTracker();
    tracker.observe("k", "one", 100, 0);
    expect(tracker.observe("k", "two", 5, 60_000).baseline).to.equal(5);
  });

  it("reports a stall only after five minutes without movement", () => {
    const tracker = new ProgressTracker();
    tracker.observe("k", "phase", 100, 0);
    expect(tracker.observe("k", "phase", 100, 4 * 60_000).isStalled).to.equal(false);
    expect(tracker.observe("k", "phase", 100, 5 * 60_000).isStalled).to.equal(true);
  });
});
