import "mocha";
import { expect } from "chai";
import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";

const scriptPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../hostScripts/update_upgrade.sh");

describe("hostScripts > update_upgrade.sh", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "update-upgrade-"));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Runs the script with an apt-get that fails for one of its commands */
  function run(failing = ""): { status: number | null; calls: string[]; lastLine?: string } {
    const log = path.join(dir, "calls");
    fs.writeFileSync(
      path.join(dir, "apt-get"),
      `#!/bin/bash\necho "$DEBIAN_FRONTEND $*" >>"${log}"\n[[ " $* " != *" ${failing || "none"} "* ]] || exit 100\n`,
      { mode: 0o755 }
    );
    const { status, stdout } = spawnSync("/bin/bash", [scriptPath], { encoding: "utf8", env: { PATH: dir } });
    return {
      status,
      calls: fs.readFileSync(log, "utf8").trim().split("\n"),
      lastLine: stdout.trim().split("\n").pop()
    };
  }

  const allCalls = ["update -y", "-y upgrade", "-y autoremove", "clean"].map((call) => `noninteractive ${call}`);
  const success = "System update and upgrade were successful.";

  it("updates and upgrades the packages", () => {
    expect(run()).to.deep.equal({ status: 0, calls: allCalls, lastLine: success });
  });

  for (const command of ["update", "clean"])
    it(`still succeeds when apt-get ${command} fails`, () => {
      expect(run(command)).to.deep.equal({ status: 0, calls: allCalls, lastLine: success });
    });

  it("fails and stops when the upgrade fails", () => {
    const { status, calls, lastLine } = run("upgrade");
    expect(status).to.equal(1);
    expect(calls).to.deep.equal(allCalls.slice(0, 2));
    expect(lastLine).to.equal("The system upgrade failed.");
  });

  it("fails when autoremove fails", () => {
    const { status, lastLine } = run("autoremove");
    expect(status).to.equal(1);
    expect(lastLine).to.contain("could not be removed");
  });
});
