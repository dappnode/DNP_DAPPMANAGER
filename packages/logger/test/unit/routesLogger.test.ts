import "mocha";
import { expect } from "chai";
import fs from "fs";
import os from "os";
import path from "path";
import { params } from "@dappnode/params";
import { routesLogger } from "../../src/logger.js";
import * as logUserAction from "../../src/logUserAction.js";

describe("routesLogger", () => {
  const originalPath = params.USER_ACTION_LOGS_DB_PATH;
  let dir: string;
  let logsPath: string;

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "routes-logger-"));
    logsPath = path.join(dir, "userActionLogs.json");
    params.USER_ACTION_LOGS_DB_PATH = logsPath;
  });

  beforeEach(() => logUserAction.set([]));

  after(() => {
    params.USER_ACTION_LOGS_DB_PATH = originalPath;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("does not store the license key of a failed premiumSetLicenseKey", () => {
    routesLogger.onError?.("premiumSetLicenseKey", Error("Failed to activate premium"), ["LICENSE-1234"]);
    expect(logUserAction.get()[0].args).to.deep.equal(["**********"]);
    expect(fs.readFileSync(logsPath, "utf8")).to.not.include("LICENSE-1234");
  });

  it("does not store the license hash of the beacon backup calls", () => {
    routesLogger.onSuccess?.("premiumBeaconBackupActivate", undefined, [{ key: "hash-1234", network: "mainnet" }]);
    expect(logUserAction.get()[0].args).to.deep.equal([{ key: "**********", network: "mainnet" }]);
  });

  it("keeps the args that are not secret", () => {
    const releaseKey = { name: "DAppnode association", key: "0x14791697260E4c9A71f18484C9f997B308e59325" };
    routesLogger.onSuccess?.("releaseTrustedKeyAdd", undefined, [releaseKey]);
    routesLogger.onSuccess?.("localProxyingEnableDisable", undefined, [true]);
    routesLogger.onSuccess?.("packageRestart", undefined, [{ dnpName: "a.dnp.dappnode.eth", serviceNames: ["b"] }]);
    expect(logUserAction.get().map((log) => log.args)).to.deep.equal([
      [{ dnpName: "a.dnp.dappnode.eth", serviceNames: ["b"] }],
      [true],
      [releaseKey]
    ]);
  });
});
