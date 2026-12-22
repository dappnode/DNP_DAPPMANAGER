import "mocha";
import { expect } from "chai";
import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";

const scriptPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../hostScripts/avahi_daemon.sh");

describe("hostScripts > avahi_daemon.sh", () => {
  let dir: string;
  let hostsFile: string;

  function stub(name: string, body: string): void {
    fs.writeFileSync(path.join(dir, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  }

  /** Runs a copy of the script with its host paths moved to the test directory */
  function run(flag: string): { status: number | null; stdout: string } {
    const script = fs
      .readFileSync(scriptPath, "utf8")
      .replaceAll("/usr/src/dappnode/logs", dir)
      .replaceAll("/etc/avahi/avahi-daemon.conf", path.join(dir, "avahi-daemon.conf"))
      .replaceAll("/etc/hosts", hostsFile);
    return spawnSync("/bin/bash", ["-c", script, "avahi_daemon.sh", flag], {
      encoding: "utf8",
      env: { PATH: `${dir}:${process.env.PATH}` }
    });
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "avahi-daemon-"));
    hostsFile = path.join(dir, "hosts");
    fs.writeFileSync(path.join(dir, "avahi-daemon.conf"), "#host-name=foo\n");
    stub("hostname", "echo mynode");
    stub("systemctl", "case $1 in is-active) echo active ;; is-enabled) echo enabled ;; esac");
    for (const name of ["avahi-daemon", "avahi-resolve", "avahi-publish"]) stub(name, "exit 0");
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  describe("--stop", () => {
    // systemctl is-active fails for a stopped unit
    const stopped = '[ "$1" != is-active ]';

    it("succeeds when avahi is stopped", () => {
      stub("systemctl", stopped);
      expect(run("--stop")).to.include({ status: 0, stdout: "Stopped AVAHI daemon\n" });
    });

    it("succeeds when avahi is not installed", () => {
      stub("systemctl", "exit 1");
      expect(run("--stop")).to.include({ status: 0, stdout: "Stopped AVAHI daemon\n" });
    });

    for (const unit of ["service", "socket"])
      it(`fails when the ${unit} still runs`, () => {
        stub("systemctl", `[ "$*" = "is-active --quiet avahi-daemon.${unit}" ]`);
        expect(run("--stop")).to.include({ status: 1, stdout: "Error stopping avahi-daemon\n" });
      });
  });

  describe("--initialize", () => {
    const testCases: { title: string; hosts: string; expected: string }[] = [
      {
        title: "adds dappnode to the line of the hostname",
        hosts: "127.0.0.1 localhost\n127.0.1.1 mynode.lan mynode\n",
        expected: "127.0.0.1 localhost\n127.0.1.1 mynode.lan mynode dappnode\n"
      },
      {
        title: "cleans the copies that older versions added",
        hosts: "127.0.0.1 localhost\n127.0.1.1\tmynode dappnode dappnode dappnode dappnode\n",
        expected: "127.0.0.1 localhost\n127.0.1.1\tmynode dappnode\n"
      },
      {
        title: "does not take similar names for dappnode",
        hosts: "127.0.1.1 mynode dappnode.local my-dappnode\n",
        expected: "127.0.1.1 mynode dappnode.local my-dappnode dappnode\n"
      },
      {
        title: "keeps a dappnode that is not the last name",
        hosts: "127.0.1.1 dappnode mynode\n",
        expected: "127.0.1.1 dappnode mynode\n"
      },
      {
        title: "keeps unrelated entries",
        hosts:
          "127.0.1.1 mynode\n# my dappnode\n172.33.1.7 my.dappnode dappnode.local\n192.168.1.9 dappnode-nas dappnode\n",
        expected:
          "127.0.1.1 mynode dappnode\n# my dappnode\n172.33.1.7 my.dappnode dappnode.local\n192.168.1.9 dappnode-nas dappnode\n"
      }
    ];

    for (const { title, hosts, expected } of testCases)
      it(title, () => {
        fs.writeFileSync(hostsFile, hosts);
        for (let i = 0; i < 3; i++) {
          expect(run("--initialize").status).to.equal(0);
          expect(fs.readFileSync(hostsFile, "utf8")).to.equal(expected);
        }
      });

    it("does not edit the file when the hostname is dappnode", () => {
      stub("hostname", "echo dappnode");
      fs.writeFileSync(hostsFile, "127.0.1.1 dappnode\n");
      expect(run("--initialize").status).to.equal(0);
      expect(fs.readFileSync(hostsFile, "utf8")).to.equal("127.0.1.1 dappnode\n");
    });
  });
});
