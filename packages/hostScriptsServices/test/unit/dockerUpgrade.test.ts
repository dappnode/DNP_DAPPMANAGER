import "mocha";
import { expect } from "chai";
import fs from "fs";
import os from "os";
import path from "path";
import { execFileSync, spawnSync } from "child_process";
import { fileURLToPath } from "url";

const scriptPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../hostScripts/docker_upgrade.sh");

function which(command: string): string | undefined {
  const { status, stdout } = spawnSync("bash", ["-c", `command -v ${command}`], { encoding: "utf8" });
  return status === 0 ? stdout.trim() : undefined;
}

const bashPath = which("bash") || "/bin/bash";
const aptConfigPath = which("apt-config");

// 50unattended-upgrades as written by the core package since 0.3.21, on Ubuntu
const coreUbuntu = `Unattended-Upgrade::Origins-Pattern {
"origin=Ubuntu,archive=\${distro_codename},label=Ubuntu";
"origin=Ubuntu,archive=\${distro_codename}-security,label=Ubuntu";
"origin=UbuntuESMApps,archive=\${distro_codename}-apps-security,label=UbuntuESMApps";
"origin=UbuntuESM,archive=\${distro_codename}-infra-security,label=UbuntuESM";
};
`;

// What `apt-config dump` prints for the file above
const coreUbuntuDump = `Unattended-Upgrade "";
Unattended-Upgrade::Origins-Pattern "";
Unattended-Upgrade::Origins-Pattern:: "origin=Ubuntu,archive=\${distro_codename},label=Ubuntu";
Unattended-Upgrade::Origins-Pattern:: "origin=Ubuntu,archive=\${distro_codename}-security,label=Ubuntu";
Unattended-Upgrade::Origins-Pattern:: "origin=UbuntuESMApps,archive=\${distro_codename}-apps-security,label=UbuntuESMApps";
Unattended-Upgrade::Origins-Pattern:: "origin=UbuntuESM,archive=\${distro_codename}-infra-security,label=UbuntuESM";
`;

// What `apt-config dump` prints for the stock file of Debian
const stockDebianDump = `Unattended-Upgrade "";
Unattended-Upgrade::Origins-Pattern "";
Unattended-Upgrade::Origins-Pattern:: "origin=Debian,codename=\${distro_codename},label=Debian";
Unattended-Upgrade::Origins-Pattern:: "origin=Debian,codename=\${distro_codename},label=Debian-Security";
Unattended-Upgrade::Origins-Pattern:: "origin=Debian,codename=\${distro_codename}-security,label=Debian-Security";
`;

const reporterDropIn =
  'Unattended-Upgrade::Origins-Pattern:: "origin=Docker,archive=jammy,component=stable,label=Docker CE";\n';
const dappnodeDropIn =
  'Unattended-Upgrade::Origins-Pattern:: "origin=Docker,archive=${distro_codename},label=Docker CE";\n';

describe("hostScripts > docker_upgrade.sh", () => {
  let dir: string;
  let binDir: string;
  let dropIn: string;
  let logFile: string;

  /** Adds an executable to the only directory in the PATH of the script */
  function stub(name: string, body: string): void {
    fs.rmSync(path.join(binDir, name), { force: true });
    fs.writeFileSync(path.join(binDir, name), `#!${bashPath}\n${body}\n`, { mode: 0o755 });
  }

  function unstub(...names: string[]): void {
    for (const name of names) fs.rmSync(path.join(binDir, name));
  }

  /** `apt-config dump` with these lines, plus the drop-in once it is written, whose entries have the same format */
  function stubAptConfig(dump: string): void {
    const dumpFile = path.join(dir, "apt-config-dump");
    fs.writeFileSync(dumpFile, dump);
    stub("apt-config", `cat "${dumpFile}"\nif [ -f "${dropIn}" ]; then grep -v '^//' "${dropIn}"; fi`);
  }

  function stubInstalledPackages(...packages: string[]): void {
    stub(
      "dpkg-query",
      `for package in ${packages.join(" ")}; do
  [ "\${!#}" = "$package" ] && echo -n "install ok installed" && exit 0
done
echo "dpkg-query: no packages found matching \${!#}" >&2
exit 1`
    );
  }

  function run(args: string[], env: NodeJS.ProcessEnv = {}): { status: number | null; stdout: string } {
    return spawnSync(bashPath, args, { encoding: "utf8", env: { PATH: binDir, ...env } });
  }

  function check(env?: NodeJS.ProcessEnv): Record<string, string> {
    const { status, stdout } = run([scriptPath, "--check"], env);
    expect(status).to.equal(0);
    return JSON.parse(stdout);
  }

  /** Runs code after loading the functions of the script, without its final switch, which would start the action */
  function runWithFunctions(code: string, env?: NodeJS.ProcessEnv): { status: number | null; stdout: string } {
    const functions = fs.readFileSync(scriptPath, "utf8").split("\ncase $1 in\n")[0];
    const setup = `DOCKER_APT_CONF_FILE="${dropIn}"\nLOG_FILE="${logFile}"`;
    return run(["-c", `${functions}\n${setup}\n${code}`], env);
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "docker-upgrade-"));
    binDir = path.join(dir, "bin");
    dropIn = path.join(dir, "52dappnode-docker");
    logFile = path.join(dir, "docker_upgrade.log");
    fs.mkdirSync(binDir);
    // Nothing else of the machine running the tests can be reached by the script
    for (const tool of ["awk", "cat", "date", "grep", "head", "rm", "sed", "tee"])
      fs.symlinkSync(
        execFileSync(bashPath, ["-c", `command -v ${tool}`], { encoding: "utf8" }).trim(),
        path.join(binDir, tool)
      );

    stub("docker", "echo 29.9.3");
    stub(
      "apt-cache",
      'echo " docker-ce | 5:29.9.3-1~ubuntu.22.04~jammy | https://download.docker.com/linux/ubuntu jammy/stable amd64 Packages"'
    );
    stub("lsb_release", "case $1 in -si) echo Ubuntu ;; -sc) echo jammy ;; esac");
    stubInstalledPackages("unattended-upgrades", "docker-ce");
    stubAptConfig(coreUbuntuDump);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  describe("--check", () => {
    const testCases: { title: string; dump: string; expected: boolean }[] = [
      { title: "stock Debian file", dump: stockDebianDump, expected: false },
      { title: "file of the core package", dump: coreUbuntuDump, expected: false },
      { title: "drop-in with a fixed codename (issue #2508)", dump: coreUbuntuDump + reporterDropIn, expected: true },
      { title: "drop-in of the dappmanager", dump: coreUbuntuDump + dappnodeDropIn, expected: true },
      {
        title: "Allowed-Origins entry of older dappmanagers",
        dump: 'Unattended-Upgrade::Allowed-Origins:: "Docker:${distro_codename}";\n',
        expected: true
      },
      {
        title: "Allowed-Origins entry separated by a space",
        dump: 'Unattended-Upgrade::Allowed-Origins:: "Docker ${distro_codename}";\n',
        expected: true
      },
      {
        title: "short field names, spaces and wildcards",
        dump: 'Unattended-Upgrade::Origins-Pattern:: "o = Docker, a = *, l = Docker*";\n',
        expected: true
      },
      {
        title: "entry for another suite",
        dump: 'Unattended-Upgrade::Origins-Pattern:: "origin=Docker,archive=focal";\n',
        expected: false
      },
      {
        title: "codename entry, which the repository of Docker does not declare",
        dump: 'Unattended-Upgrade::Origins-Pattern:: "origin=Docker,codename=${distro_codename}";\n',
        expected: false
      },
      {
        title: "Docker in an unrelated option",
        dump: 'Unattended-Upgrade::Package-Blacklist:: "origin=Docker";\n',
        expected: false
      },
      { title: "empty entry", dump: 'Unattended-Upgrade::Origins-Pattern:: "";\n', expected: false }
    ];

    for (const { title, dump, expected } of testCases)
      it(`${expected ? "accepts" : "rejects"}: ${title}`, () => {
        stubAptConfig(dump);
        expect(check().isDockerInUnattendedUpgrades).to.equal(String(expected));
      });

    it("rejects a valid entry when unattended-upgrades is not installed or was removed", () => {
      stubAptConfig(dappnodeDropIn);
      stubInstalledPackages("docker-ce");
      expect(check().isDockerInUnattendedUpgrades).to.equal("false");
      stub("dpkg-query", 'echo -n "deinstall ok config-files"');
      expect(check().isDockerInUnattendedUpgrades).to.equal("false");
    });

    it("accepts unattended-upgrades on hold, which still runs", () => {
      stubAptConfig(dappnodeDropIn);
      stub("dpkg-query", 'echo -n "hold ok installed"');
      expect(check().isDockerInUnattendedUpgrades).to.equal("true");
    });

    it("keeps the shape of its output and writes nothing", () => {
      const result = check();
      expect(result).to.have.all.keys(
        "isDockerInstalledThroughApt",
        "isDockerInUnattendedUpgrades",
        "dockerHostVersion",
        "dockerLatestVersion"
      );
      expect(result.dockerHostVersion).to.equal("29.9.3");
      expect(result.dockerLatestVersion).to.equal("29.9.3");
      expect(fs.existsSync(dropIn)).to.equal(false);
    });

    for (const missing of ["apt-config", "dpkg-query", "docker", "lsb_release"])
      it(`prints valid JSON without ${missing}`, () => {
        unstub(missing);
        expect(check().isDockerInUnattendedUpgrades).to.equal("false");
      });

    it("takes the codename from os-release without lsb_release", function () {
      const osRelease = fs.existsSync("/etc/os-release") ? fs.readFileSync("/etc/os-release", "utf8") : "";
      if (!/^VERSION_CODENAME=./m.test(osRelease)) this.skip();
      unstub("lsb_release");
      stubAptConfig(dappnodeDropIn);
      expect(check().isDockerInUnattendedUpgrades).to.equal("true");
    });

    it("prints valid JSON without any of the tools", () => {
      unstub("apt-config", "dpkg-query", "docker", "lsb_release", "apt-cache");
      expect(check()).to.include({
        isDockerInUnattendedUpgrades: "false",
        dockerHostVersion: "",
        dockerLatestVersion: ""
      });
    });
  });

  describe("--check with the real apt-config", () => {
    let env: NodeJS.ProcessEnv;
    let confDir: string;

    before(function () {
      if (!aptConfigPath) this.skip();
    });

    beforeEach(() => {
      confDir = path.join(dir, "apt.conf.d");
      dropIn = path.join(confDir, "52dappnode-docker");
      fs.mkdirSync(confDir);
      const aptConf = path.join(dir, "apt.conf");
      fs.writeFileSync(aptConf, `Dir::Etc::parts "${confDir}";\nDir::Etc::main "/dev/null";\n`);
      env = { APT_CONFIG: aptConf };
      fs.rmSync(path.join(binDir, "apt-config"));
      fs.symlinkSync(aptConfigPath as string, path.join(binDir, "apt-config"));
      fs.writeFileSync(path.join(confDir, "50unattended-upgrades"), coreUbuntu);
    });

    it("reads drop-ins but not comments nor cleared entries", () => {
      const userDropIn = path.join(confDir, "90-docker-unattended-upgrades");
      expect(check(env).isDockerInUnattendedUpgrades).to.equal("false");
      fs.writeFileSync(userDropIn, `//${reporterDropIn}`);
      expect(check(env).isDockerInUnattendedUpgrades).to.equal("false");
      fs.writeFileSync(userDropIn, reporterDropIn);
      expect(check(env).isDockerInUnattendedUpgrades).to.equal("true");
      fs.writeFileSync(userDropIn, `${reporterDropIn}#clear Unattended-Upgrade::Origins-Pattern;\n`);
      expect(check(env).isDockerInUnattendedUpgrades).to.equal("false");
    });

    it("passes after adding docker, without editing the file of the core package", () => {
      expect(runWithFunctions("addDockerToUnattendedUpgrades", env).status).to.equal(0);
      expect(check(env).isDockerInUnattendedUpgrades).to.equal("true");
      expect(fs.readFileSync(path.join(confDir, "50unattended-upgrades"), "utf8")).to.equal(coreUbuntu);
    });
  });

  describe("addDockerToUnattendedUpgrades", () => {
    it("writes only the origin of Docker, with the codename left as a variable", () => {
      expect(runWithFunctions("addDockerToUnattendedUpgrades").status).to.equal(0);
      const lines = fs.readFileSync(dropIn, "utf8").trim().split("\n");
      expect(lines).to.have.length(2);
      expect(lines[0]).to.match(/^\/\/ /);
      expect(lines[1] + "\n").to.equal(dappnodeDropIn);
    });

    it("writes nothing when docker is already allowed", () => {
      stubAptConfig(coreUbuntuDump + reporterDropIn);
      expect(runWithFunctions("addDockerToUnattendedUpgrades").status).to.equal(0);
      expect(fs.existsSync(dropIn)).to.equal(false);
    });

    it("removes the drop-in and fails when apt cannot read its configuration", () => {
      stub("apt-config", `[ ! -f "${dropIn}" ] || exit 100`);
      expect(runWithFunctions("addDockerToUnattendedUpgrades").status).to.equal(1);
      expect(fs.existsSync(dropIn)).to.equal(false);
    });

    it("fails when the drop-in has no effect", () => {
      stub("apt-config", "exit 0");
      expect(runWithFunctions("addDockerToUnattendedUpgrades").status).to.equal(1);
    });

    it("fails when the drop-in cannot be written", () => {
      dropIn = path.join(dir, "missing-directory", "52dappnode-docker");
      expect(runWithFunctions("addDockerToUnattendedUpgrades").status).to.equal(1);
    });

    it("fails when unattended-upgrades cannot be installed", () => {
      stubInstalledPackages("docker-ce");
      stub("apt-get", "exit 100");
      expect(runWithFunctions("addDockerToUnattendedUpgrades").status).to.equal(1);
      expect(fs.existsSync(dropIn)).to.equal(false);
    });
  });

  describe("upgradeDocker", () => {
    /** Runs the upgrade with the steps that change the host replaced by a message */
    function upgrade({ throughApt = true } = {}): { status: number | null; stdout: string } {
      return runWithFunctions(`
installDocker() { echo INSTALL; }
internetAndDnsActive() { echo INTERNET; }
aliasDockerCompose() { echo ALIAS; }
getIsDockerInstalledThroughApt() { isDockerInstalledThroughApt=${throughApt}; }
upgradeDocker`);
    }

    const packages = ["docker-ce", "docker-ce-cli", "containerd.io", "docker-buildx-plugin", "docker-compose-plugin"];

    beforeEach(() => {
      stubInstalledPackages("unattended-upgrades", ...packages);
      stub("apt-get", 'echo "apt-get $*"');
      // dpkg --compare-versions <a> ge <b>, enough for x.y.z versions
      stub("dpkg", `[ "$2" = "$4" ] || [ "$(printf '%s\\n' "$2" "$4" | sort -V | head -n 1)" = "$4" ]`);
      fs.symlinkSync(which("sort") as string, path.join(binDir, "sort"));
    });

    it("only adds docker to unattended upgrades when docker is up to date", () => {
      const { status, stdout } = upgrade();
      expect(status).to.equal(0);
      expect(stdout).to.not.contain("INSTALL").and.not.contain("INTERNET");
      expect(stdout).not.to.contain("apt-get install");
      expect(stdout).to.contain("ALIAS");
      expect(fs.existsSync(dropIn)).to.equal(true);
    });

    for (const component of packages.slice(1)) {
      it(`repairs a missing ${component} without reinstalling the engine`, () => {
        stubInstalledPackages("unattended-upgrades", ...packages.filter((pkg) => pkg !== component));
        const { status, stdout } = upgrade();
        expect(status).to.equal(0);
        expect(stdout.split("\n")).to.include(`apt-get install -y ${component}`);
        expect(stdout).not.to.contain("INSTALL");
      });
    }

    it("fails before creating an alias when Compose cannot be installed", () => {
      stubInstalledPackages("unattended-upgrades", ...packages.slice(0, -1));
      stub("apt-get", 'if [ "$1" = install ]; then exit 100; fi');
      const { status, stdout } = upgrade();
      expect(status).to.equal(1);
      expect(stdout).not.to.contain("ALIAS").and.not.to.contain("Docker upgrade finished");
    });

    it("continues when the apt package index cannot be updated", () => {
      stub("apt-get", "exit 100");
      const { status, stdout } = upgrade();
      expect(status).to.equal(0);
      expect(stdout).to.contain("Failed to update the apt packages").and.not.contain("INSTALL");
    });

    const installCases: { title: string; prepare: () => void; throughApt?: boolean }[] = [
      { title: "docker is outdated", prepare: () => stub("docker", "echo 29.9.2") },
      { title: "the running version is unknown", prepare: () => unstub("docker") },
      { title: "the latest version is unknown", prepare: () => stub("apt-cache", "exit 0") },
      { title: "docker-ce is not installed", prepare: () => stubInstalledPackages("unattended-upgrades") },
      { title: "docker is not installed through apt", prepare: () => {}, throughApt: false }
    ];

    for (const { title, prepare, throughApt } of installCases)
      it(`installs docker when ${title}`, () => {
        prepare();
        const { status, stdout } = upgrade({ throughApt });
        expect(status).to.equal(0);
        expect(stdout).to.match(/INTERNET\nINSTALL\n/);
        expect(fs.existsSync(dropIn)).to.equal(true);
      });
  });

  describe("installDocker", () => {
    const newPackages = "docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin";
    const previousRepository = "deb https://download.docker.com/linux/ubuntu focal stable\n";
    let listFile: string;
    let keyFile: string;

    /** Runs the installation and returns the apt-get commands it used, without their options */
    function install(): { status: number | null; stdout: string; apt: string[] } {
      const aptLog = path.join(dir, "apt.log");
      const result = runWithFunctions(
        `DOCKER_LIST_FILE="${listFile}"\nDOCKER_KEY_FILE="${keyFile}"\ngetDowloadUrls\ninstallDocker\necho DONE`,
        { APT_LOG: aptLog, TMPDIR: dir }
      );
      const calls = fs.existsSync(aptLog) ? fs.readFileSync(aptLog, "utf8").trim().split("\n") : [];
      return { ...result, apt: calls.map((call) => call.replace(/ -y| -o \S+/g, "")) };
    }

    /** apt-get that logs its arguments and fails when they match a pattern */
    function stubAptGet(failing = "nothing"): void {
      stub("apt-get", `echo "$*" >>"$APT_LOG"\n[[ "$*" != ${failing} ]] || exit 100`);
    }

    beforeEach(() => {
      listFile = path.join(dir, "docker.list");
      keyFile = path.join(dir, "keyrings", "docker.asc");
      for (const tool of ["mktemp", "install"]) fs.symlinkSync(which(tool) as string, path.join(binDir, tool));
      stub("dpkg", "echo amd64");
      stub("curl", 'echo key >"${!#}"');
      stubInstalledPackages("docker.io", "containerd", "runc");
      stubAptGet();
    });

    it("downloads everything first, then replaces the legacy packages in one operation", () => {
      const { status, stdout, apt } = install();
      expect(status).to.equal(0);
      expect(stdout).to.contain("DONE");
      expect(apt).to.deep.equal([
        "install ca-certificates curl gnupg",
        "update",
        `install ${newPackages} docker.io- containerd- runc- --download-only`,
        `install ${newPackages} docker.io- containerd- runc-`
      ]);
      expect(fs.readFileSync(keyFile, "utf8")).to.equal("key\n");
      expect(fs.readFileSync(listFile, "utf8")).to.match(
        /^deb \[arch=amd64 signed-by=\S+docker\.asc\] https:\/\/download\.docker\.com\/linux\/ubuntu \S* ?stable\n$/
      );
    });

    it("removes nothing on a host that already uses the repository of docker", () => {
      stubInstalledPackages(...newPackages.split(" "));
      const { status, apt } = install();
      expect(status).to.equal(0);
      expect(apt[3]).to.equal(`install ${newPackages}`);
    });

    it("continues when the package index or the tools cannot be updated", () => {
      stubAptGet('@(update|*"ca-certificates"*)');
      const { status, apt } = install();
      expect(status).to.equal(0);
      expect(apt).to.have.length(4);
    });

    for (const previous of [undefined, previousRepository]) {
      const title = previous ? "puts back the previous repository" : "removes the new repository";

      it(`installs nothing and ${title} when docker cannot be downloaded`, () => {
        if (previous) fs.writeFileSync(listFile, previous);
        stubAptGet("*--download-only*");
        const { status, stdout, apt } = install();
        expect(status).to.equal(1);
        expect(stdout).to.contain("Docker was not changed").and.not.contain("DONE");
        expect(apt[apt.length - 1]).to.contain("--download-only");
        expect(fs.existsSync(listFile) ? fs.readFileSync(listFile, "utf8") : undefined).to.equal(previous);
      });
    }

    it("changes nothing when the key cannot be downloaded", () => {
      fs.mkdirSync(path.dirname(keyFile));
      fs.writeFileSync(keyFile, "old key");
      stub("curl", "exit 22");
      const { status, stdout, apt } = install();
      expect(status).to.equal(1);
      expect(stdout).to.contain("Docker was not changed");
      expect(apt).to.deep.equal(["install ca-certificates curl gnupg"]);
      expect(fs.readFileSync(keyFile, "utf8")).to.equal("old key");
      expect(fs.existsSync(listFile)).to.equal(false);
    });

    it("fails and says whether docker still runs when the installation fails", () => {
      stubAptGet('*"runc-"');
      const running = install();
      expect(running.status).to.equal(1);
      expect(running.stdout).to.contain("Docker still runs");
      stub("docker", "exit 1");
      const stopped = install();
      expect(stopped.status).to.equal(1);
      expect(stopped.stdout).to.contain("it does not run").and.contain("dpkg --configure -a");
    });

    it("does not touch the services when docker runs", () => {
      stub("systemctl", "echo SYSTEMCTL");
      expect(install().stdout).to.not.contain("SYSTEMCTL");
    });

    it("restarts docker with its socket when it did not start", () => {
      const restarted = path.join(dir, "restarted");
      stub("systemctl", `if [ "$*" = "restart docker.socket docker.service" ]; then echo >"${restarted}"; fi`);
      stub("docker", `[ -f "${restarted}" ] && echo 29.9.3`);
      const { status, stdout } = install();
      expect(status).to.equal(0);
      expect(stdout).to.contain("DONE");
    });

    it("fails when docker is installed but does not run", () => {
      stub("docker", "exit 1");
      stub("systemctl", "exit 1");
      const { status, stdout } = install();
      expect(status).to.equal(1);
      expect(stdout).to.contain("Docker was installed but it does not run").and.not.contain("DONE");
    });
  });
});
