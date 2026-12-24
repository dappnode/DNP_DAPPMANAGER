import "mocha";
import { expect } from "chai";
import { spawn, spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

const scriptPath = path.resolve("hostScripts/recreate_dappnode.sh");
const dappmanager = "DAppNodeCore-dappmanager.dnp.dappnode.eth";
const bind = "DAppNodeCore-bind.dnp.dappnode.eth";
const userPackage = "DAppNodePackage-geth.dnp.dappnode.eth";
const restartHelper = "DAppNodeTool-restart.dnp.dappnode.eth";
const leftover = `0123456789ab_${dappmanager}`;

/**
 * Stub of the docker CLI. Each file in $STUB_DIR/containers is a container named as the file.
 * Each line is what one look at it returns, as "<status> <restart count>": reading the status
 * moves to the next line, and the last one stays. A successful restart or compose up sets
 * the dappmanager to the contents of $STUB_DIR/after-<command>, or to "running 0".
 * Commands that change something are recorded in $STUB_DIR/actions
 */
const dockerStub = `#!/bin/bash
containers="$STUB_DIR/containers"
fails() { grep -qxF "$1" "$STUB_DIR/failing" 2>/dev/null && echo "stub error: $1" >&2; }
fails info && exit 1
case "$1" in
info) exit 0 ;;
ps)
  for file in "$containers"/*; do
    [ -f "$file" ] || continue
    case "$2 $(head -n 1 "$file")" in
      "-a "* | *" running "* | *" restarting "* | *" paused "*) basename "$file" ;;
    esac
  done ;;
container)
  file="$containers/\${!#}"
  # Docker prints an empty line when the container does not exist
  [ -f "$file" ] || { echo; exit 1; }
  read -r status count <"$file"
  case "$4" in
  *Status*) echo "$status"; [ "$(wc -l <"$file")" -gt 1 ] && sed -i 1d "$file" ;;
  *RestartCount*) echo "$count" ;;
  *StartedAt*) cat "$STUB_DIR/started-at" 2>/dev/null || date -Iseconds ;;
  esac
  exit 0 ;;
rename) echo "$*" >>"$STUB_DIR/actions"; mv "$containers/$2" "$containers/$3" ;;
restart | compose)
  echo "$*" >>"$STUB_DIR/actions"
  fails "$1" && exit 1
  { cat "$STUB_DIR/after-$1" 2>/dev/null || echo "running 0"; } >"$containers/${dappmanager}" ;;
esac
`;

// Serves $STUB_DIR/installer as the installer
const wgetStub = `#!/bin/bash
echo "download \${!#}" >>"$STUB_DIR/actions"
cat "$STUB_DIR/installer" >"$3"
`;

const installerStub = `#!/usr/bin/env bash
echo "installer UPDATE=$UPDATE PACKAGES=$PACKAGES" >>"$STUB_DIR/actions"
echo "vpn credentials"
echo "running 0" >"$STUB_DIR/containers/${dappmanager}"
`;

const systemctlStub = `#!/bin/bash
cat "$STUB_DIR/unit-$2" 2>/dev/null || { echo inactive; exit 3; }
`;

describe("hostScripts > recreate_dappnode.sh", function () {
  this.timeout(20 * 1000);

  const url = "http://installer.test";
  const restart = `restart ${dappmanager}`;
  const download = `download ${url}`;
  const minimal = "BIND,DAPPMANAGER,NOTIFICATIONS,PREMIUM";
  const installer = `installer UPDATE=true PACKAGES=${minimal}`;
  const crashLoop = "restarting 4\nrestarting 6";
  let dir: string;
  let compose: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "recreate-dappnode-"));
    for (const subdir of ["bin", "containers", "DNCORE", "logs"]) fs.mkdirSync(path.join(dir, subdir));
    const stubs = { docker: dockerStub, systemctl: systemctlStub, wget: wgetStub };
    for (const [name, stub] of Object.entries(stubs)) write(`bin/${name}`, stub, 0o755);
    // Enough free space, whatever the machine has
    write("bin/df", '#!/bin/bash\necho; echo "- - - $(cat "$STUB_DIR/free-mb" 2>/dev/null || echo 9000)"', 0o755);
    write("installer", installerStub);
    write("DNCORE/docker-compose-dappmanager.yml", "");
    write("DNCORE/docker-compose-bind.yml", "");
    write(`containers/${bind}`, "running 0\n");
    compose = `compose -f ${path.join(dir, "DNCORE/docker-compose-dappmanager.yml")} up -d --force-recreate`;
    env = {
      PATH: `${path.join(dir, "bin")}:${process.env.PATH}`,
      STUB_DIR: dir,
      DNCORE_DIR: path.join(dir, "DNCORE"),
      LOG_DIR: path.join(dir, "logs"),
      LOCK_FILE: path.join(dir, "lock"),
      INSTALLER_URL: url,
      SETTLE_SECONDS: "0",
      WATCH_SECONDS: "1"
    };
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  function write(file: string, content: string, mode = 0o644): void {
    fs.writeFileSync(path.join(dir, file), content, { mode });
  }

  function remove(file: string): void {
    fs.rmSync(path.join(dir, file), { recursive: true });
  }

  function read(file: string): string {
    const filePath = path.join(dir, file);
    return fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";
  }

  const setDappmanager = (looks: string): void => write(`containers/${dappmanager}`, `${looks}\n`);
  const setFailing = (...commands: string[]): void => write("failing", commands.join("\n") + "\n");

  function run(): { code: number | null; actions: string[]; log: string } {
    const { status } = spawnSync("bash", [scriptPath], { env });
    return {
      code: status,
      actions: read("actions").split("\n").filter(Boolean),
      log: read("logs/recreate_dappnode.log")
    };
  }

  function expectRun(code: number, actions: string[], logged?: string): void {
    const result = run();
    expect({ code: result.code, actions: result.actions }, result.log).to.deep.equal({ code, actions });
    if (logged === undefined) expect(result.log).to.equal("");
    else expect(result.log).to.include(logged);
  }

  describe("nothing to recover", () => {
    it("does nothing and logs nothing when the dappmanager is running", () => {
      setDappmanager("running 0");
      expectRun(0, []);
    });

    it("does not watch a dappmanager that restarted long ago", () => {
      setDappmanager("running 9");
      write("started-at", "2024-01-30T10:00:00.123456789Z");
      env.WATCH_SECONDS = "60";
      expectRun(0, []);
    });

    it("accepts a single restart", () => {
      setDappmanager("restarting 1\nrunning 2");
      expectRun(0, []);
    });

    it("reports a missing compose file without touching a running dappmanager", () => {
      setDappmanager("running 0");
      remove("DNCORE/docker-compose-dappmanager.yml");
      expectRun(1, [], "does not exist");
    });

    it("does not act on a transient state", () => {
      // Looks: guards, main and after settling
      setDappmanager("exited 0\nexited 0\nrunning 0");
      expectRun(0, []);
    });
  });

  describe("guards", () => {
    it("does not take an unreachable docker for a missing container", () => {
      setFailing("info");
      expectRun(1, [], "Docker is not reachable");
    });

    for (const unit of ["docker-upgrade.service", "os-upgrade.service", "update-upgrade-host.service"])
      it(`waits for ${unit}, even without docker`, () => {
        write(`unit-${unit}`, "activating\n");
        setFailing("info");
        expectRun(0, []);
      });

    it("waits for a dappmanager self-update", () => {
      setDappmanager("exited 0");
      write(`containers/${restartHelper}`, "running 0\n");
      expectRun(0, []);
    });

    for (const status of ["exited", "removed"])
      it(`respects a node stopped on purpose, dappmanager ${status}`, () => {
        if (status !== "removed") setDappmanager(`${status} 0`);
        write(`containers/${bind}`, "exited 0\n");
        write(`containers/${userPackage}`, "running 0\n");
        expectRun(0, [], "stopped on purpose");
      });

    it("does nothing when dappnode was uninstalled", () => {
      remove("DNCORE");
      expectRun(0, []);
    });

    it("does not overlap another run", async () => {
      setDappmanager("exited 0");
      const holder = spawn("flock", [path.join(dir, "lock"), "-c", "echo locked; read line"]);
      await new Promise((resolve) => holder.stdout.once("data", resolve));
      try {
        expectRun(0, []);
      } finally {
        holder.stdin.end("\n");
      }
    });
  });

  describe("local recovery", () => {
    for (const status of ["created", "exited", "dead", "paused"])
      it(`restarts a container in status ${status}`, () => {
        setDappmanager(`${status} 0`);
        expectRun(0, [restart], "recovered");
      });

    it("recreates the container when the restart fails", () => {
      setDappmanager("exited 0");
      setFailing("restart");
      expectRun(0, [restart, compose], "stub error: restart");
    });

    it("recreates the container when it does not stay up after the restart", () => {
      setDappmanager("exited 0");
      write("after-restart", "exited 0\n");
      expectRun(0, [restart, compose], "recovered");
    });

    it("recreates a missing container", () => {
      write(`containers/my-${dappmanager}`, "running 0\n");
      expectRun(0, [compose], "recovered");
    });

    it("recreates a container in a crash loop", () => {
      setDappmanager(crashLoop);
      expectRun(0, [compose], "crash-looping");
    });

    it("restores the name left by an interrupted update", () => {
      write(`containers/${leftover}`, "created 0\n");
      expectRun(0, [`rename ${leftover} ${dappmanager}`, restart], "interrupted update");
    });
  });

  describe("reinstall", () => {
    it("reinstalls when the recreated container is still in a crash loop", () => {
      setDappmanager(crashLoop);
      write("after-compose", `${crashLoop}\n`);
      expectRun(0, [compose, download, installer], "exit code 0");
      expect(read("logs/recreate_dappnode.log")).to.not.include("vpn credentials");
    });

    it("reinstalls when the restart and compose up fail", () => {
      setDappmanager("exited 0");
      setFailing("restart", "compose");
      expectRun(0, [restart, compose, download, installer], "recovered");
    });

    it("reinstalls everything when every container and compose file is missing", () => {
      remove(`containers/${bind}`);
      remove("DNCORE/docker-compose-dappmanager.yml");
      remove("DNCORE/docker-compose-bind.yml");
      expectRun(0, [download, "installer UPDATE=true PACKAGES="], "packages: all");
    });

    it("keeps the optional core packages of the node", () => {
      remove("DNCORE/docker-compose-dappmanager.yml");
      for (const name of ["wireguard", "ipfs"]) write(`DNCORE/docker-compose-${name}.yml`, "");
      expectRun(0, [download, `${installer},IPFS,WIREGUARD`], "recovered");
    });

    it("runs at most once a day", () => {
      setFailing("compose");
      write("installer", "#!/bin/bash\nexit 7\n");
      expectRun(1, [compose, download], "exit code 7");
      expectRun(1, [compose, download, compose], "already reinstalled");
      const yesterday = Date.now() / 1000 - 25 * 60 * 60;
      fs.utimesSync(path.join(dir, "logs/recreate_dappnode.last_reinstall"), yesterday, yesterday);
      expectRun(1, [compose, download, compose, compose, download], "exit code 7");
    });

    const invalidInstallers = {
      empty: "",
      "an error page": "<html>502 Bad Gateway</html>",
      "plain text": "touch hacked",
      truncated: "#!/bin/bash\nmain() {\n  echo"
    };
    for (const [name, content] of Object.entries(invalidInstallers))
      it(`does not run an installer that is ${name}, nor count it as an attempt`, () => {
        setFailing("compose");
        write("installer", content);
        expectRun(1, [compose, download], "not a valid installer");
        expect(read("logs/recreate_dappnode.log")).to.not.include("Reinstalling");
        expect(fs.existsSync(path.join(dir, "logs/recreate_dappnode.last_reinstall"))).to.equal(false);
      });

    it("fails when the download fails", () => {
      setFailing("compose");
      remove("installer");
      expectRun(1, [compose, download], "Could not download");
    });

    it("does not reinstall without free disk space", () => {
      setFailing("compose");
      write("free-mb", "100");
      expectRun(1, [compose], "free disk space");
    });

    const duringDownload = {
      "a self-update starts": `echo "running 0" >"$STUB_DIR/containers/${restartHelper}"`,
      "an OS upgrade starts": `echo activating >"$STUB_DIR/unit-os-upgrade.service"`,
      "the dappmanager recovers": `echo "running 0" >"$STUB_DIR/containers/${dappmanager}"`
    };
    for (const [event, change] of Object.entries(duringDownload))
      it(`skips reinstall without starting the cooldown when ${event} during download`, () => {
        setFailing("compose");
        write("bin/wget", wgetStub + change + "\n");
        expectRun(0, [compose, download], "Running: docker compose");
        expect(fs.existsSync(path.join(dir, "logs/recreate_dappnode.last_reinstall"))).to.equal(false);
      });

    it("does not reinstall when an update starts in the meantime", () => {
      setFailing("compose");
      // compose up fails because the upgrade is removing docker
      write(
        "bin/docker",
        dockerStub.replace("compose)\n", 'compose)\n  echo activating >"$STUB_DIR/unit-docker-upgrade.service"\n')
      );
      expectRun(0, [compose], "Running: docker compose");
    });
  });
});
