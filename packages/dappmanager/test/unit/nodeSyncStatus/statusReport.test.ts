import "mocha";
import { expect } from "chai";
import { getLatestReport, parseStatusReport } from "../../../src/nodeSyncStatus/statusReport.js";

describe("nodeSyncStatus > statusReport", () => {
  describe("parseStatusReport", () => {
    it("reads the JSON object on the last line of the output", () => {
      const output = 'some warning\n{"version":1,"state":"syncing","phase":"Executing blocks","progress":61.4}\n';
      expect(parseStatusReport(output)).to.deep.equal({
        version: 1,
        state: "syncing",
        phase: "Executing blocks",
        progress: 61.4
      });
    });

    it("keeps the fields it knows and ignores the rest", () => {
      const report = parseStatusReport(
        JSON.stringify({
          version: 1,
          state: "syncing",
          height: 19_950_000,
          headTime: 1_764_300_000,
          position: 19_950_000,
          target: 20_000_000,
          peers: 42,
          awaitingTarget: false,
          background: "Indexing transactions",
          issues: ["Low disk space"],
          details: [{ label: "Stage", value: "Execution" }],
          somethingNew: { nested: true }
        })
      );
      expect(report).to.deep.equal({
        version: 1,
        state: "syncing",
        height: 19_950_000,
        headTime: 1_764_300_000,
        position: 19_950_000,
        target: 20_000_000,
        peers: 42,
        background: "Indexing transactions",
        issues: ["Low disk space"],
        details: [{ label: "Stage", value: "Execution" }]
      });
    });

    it("rejects output that is not a report of this version", () => {
      expect(parseStatusReport("")).to.equal(null);
      expect(parseStatusReport("healthy")).to.equal(null);
      expect(parseStatusReport('{"state":"synced"}')).to.equal(null);
      expect(parseStatusReport('{"version":2,"state":"synced"}')).to.equal(null);
      expect(parseStatusReport('{"version":1,"state":"great"}')).to.equal(null);
      expect(parseStatusReport('[{"version":1,"state":"synced"}]')).to.equal(null);
    });

    it("rejects a report over the size limit", () => {
      const report = JSON.stringify({ version: 1, state: "syncing", phase: "x".repeat(3000) });
      expect(parseStatusReport(report)).to.equal(null);
    });

    it("cuts text to length, strips control characters and caps the lists", () => {
      const report = parseStatusReport(
        JSON.stringify({
          version: 1,
          state: "syncing",
          phase: `Downloading\n\tstate ${"y".repeat(100)}`,
          progress: 250,
          issues: ["a", 2, "c", "d", "e", "f", "g"].map(String),
          details: Array.from({ length: 12 }, (_, i) => ({ label: `L${i}`, value: i }))
        })
      );
      expect(report?.phase).to.have.length(60);
      expect(report?.phase?.startsWith("Downloading state")).to.equal(true);
      expect(report?.progress).to.equal(100);
      expect(report?.issues).to.have.length(5);
      expect(report?.details).to.have.length(8);
      expect(report?.details?.[0]).to.deep.equal({ label: "L0", value: "0" });
    });

    it("drops values of the wrong type instead of failing", () => {
      const report = parseStatusReport(
        JSON.stringify({ version: 1, state: "syncing", progress: "half", height: -5, peers: "many", phase: {} })
      );
      expect(report).to.deep.equal({ version: 1, state: "syncing" });
    });
  });

  describe("getLatestReport", () => {
    const nowMs = Date.parse("2026-11-30T12:00:00Z");
    const output = '{"version":1,"state":"starting","phase":"Downloading snapshot","progress":37.2}';

    it("takes the latest healthcheck run", () => {
      const log = [
        { End: "2026-11-30T11:59:00Z", Output: '{"version":1,"state":"starting"}' },
        { End: "2026-11-30T11:59:30Z", Output: output }
      ];
      expect(getLatestReport(log, 30, nowMs)?.phase).to.equal("Downloading snapshot");
    });

    it("ignores a run older than three intervals", () => {
      const log = [{ End: "2026-11-30T11:58:00Z", Output: output }];
      expect(getLatestReport(log, 30, nowMs)).to.equal(null);
      expect(getLatestReport(log, 60, nowMs)?.state).to.equal("starting");
    });

    it("returns null without a healthcheck log", () => {
      expect(getLatestReport(undefined, 30, nowMs)).to.equal(null);
      expect(getLatestReport([], 30, nowMs)).to.equal(null);
      expect(getLatestReport([{ End: "not a date", Output: output }], 30, nowMs)).to.equal(null);
    });
  });
});
