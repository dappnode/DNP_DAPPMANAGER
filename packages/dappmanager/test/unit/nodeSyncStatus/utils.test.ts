import "mocha";
import { expect } from "chai";
import { describeConnectionError, formatDuration, shortMessage } from "../../../src/nodeSyncStatus/utils.js";

describe("nodeSyncStatus > utils", () => {
  it("keeps the first line of a client message and cuts it to fit a tooltip", () => {
    expect(shortMessage("header not found\nstack trace")).to.equal("header not found");
    const long = shortMessage("x".repeat(500));
    expect(long).to.have.length(120);
    expect(long.endsWith("…")).to.equal(true);
  });

  it("names connection errors by their code and ignores other errors", () => {
    const refused = new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
    expect(describeConnectionError(refused)).to.equal("Connection refused");
    expect(describeConnectionError(new SyntaxError("Unexpected token '<', \"<html>\" is not valid JSON"))).to.equal(
      null
    );
  });

  it("formats durations", () => {
    expect(formatDuration(45)).to.equal("45 s");
    expect(formatDuration(600)).to.equal("10 min");
    expect(formatDuration(3 * 86_400 + 4 * 3600)).to.equal("3 d 4 h");
  });
});
