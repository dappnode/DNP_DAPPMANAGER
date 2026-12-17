import "mocha";
import { expect } from "chai";
import {
  OsUpgradeCheck,
  OS_UPGRADE_BACKUP_MAX_AGE_MS,
  debianReleaseName,
  getOsUpgradeRequirements,
  getOsUpgradeTarget,
  parseOsUpgradeCheck,
  parseOsUpgradeStatus
} from "../../src/hostScripts/scripts/osUpgrade.js";

// Exactly what `os_upgrade.sh --check` printed on a Debian 11 test host
const checkOutput =
  '{"os": "debian", "currentCodename": "bullseye", "currentName": "Debian 11 (bullseye)", "targetCodename": "bookworm", "targetName": "Debian 12 (bookworm)", "resumeTarget": "", "rootFreeMb": "52341", "aptCacheFreeMb": "52341", "bootFreeMb": "52341", "minRootFreeMb": "5000", "minBootFreeMb": "150", "isDockerInstalledThroughApt": "true", "isDpkgHealthy": "true", "heldPackages": "", "canReachTargetRepo": "true", "thirdPartySources": "0"}';

const readyCheck: OsUpgradeCheck = parseOsUpgradeCheck(checkOutput);
const now = Date.parse("2026-12-17T12:00:00Z");
const oneHourAgo = now - 60 * 60 * 1000;

function failing(check: OsUpgradeCheck, lastBackupDownloadedAt: number | null = oneHourAgo): string[] {
  return getOsUpgradeRequirements(check, lastBackupDownloadedAt, now)
    .filter((requirement) => !requirement.ok)
    .map((requirement) => requirement.title);
}

describe("hostScripts > osUpgrade", () => {
  describe("parseOsUpgradeCheck", () => {
    it("turns the strings printed by the script into typed facts", () => {
      expect(readyCheck).to.deep.equal({
        os: "debian",
        currentCodename: "bullseye",
        targetCodename: "bookworm",
        resumeTarget: "",
        rootFreeMb: 52341,
        aptCacheFreeMb: 52341,
        bootFreeMb: 52341,
        minRootFreeMb: 5000,
        minBootFreeMb: 150,
        isDockerInstalledThroughApt: true,
        isDpkgHealthy: true,
        heldPackages: [],
        canReachTargetRepo: true,
        thirdPartySources: 0
      });
    });

    it("splits the held packages", () => {
      const check = parseOsUpgradeCheck(checkOutput.replace('"heldPackages": ""', '"heldPackages": "tar docker-ce"'));
      expect(check.heldPackages).to.deep.equal(["tar", "docker-ce"]);
    });
  });

  describe("parseOsUpgradeStatus", () => {
    it("reports that no upgrade ever ran", () => {
      expect(parseOsUpgradeStatus('{"state": "none", "serviceActive": "false"}')).to.deep.equal({ state: "none" });
    });

    it("names the releases of a finished upgrade", () => {
      const status = parseOsUpgradeStatus(
        '{"state": "success", "step": "done", "from": "bullseye", "to": "bookworm", "startedAt": "2026-12-17T10:00:00Z", "finishedAt": "2026-12-17T10:31:00Z", "message": "Upgraded to Debian 12 (bookworm)", "serviceActive": "false"}'
      );
      expect(status).to.deep.equal({
        state: "success",
        step: "done",
        from: "Debian 11 (bullseye)",
        to: "Debian 12 (bookworm)",
        startedAt: "2026-12-17T10:00:00Z",
        finishedAt: "2026-12-17T10:31:00Z",
        message: "Upgraded to Debian 12 (bookworm)"
      });
    });

    it("keeps running while the host service is active", () => {
      const status = parseOsUpgradeStatus(
        '{"state": "running", "step": "installing", "from": "bullseye", "to": "bookworm", "startedAt": "2026-12-17T10:00:00Z", "finishedAt": "", "message": "", "serviceActive": "true"}'
      );
      expect(status.state).to.equal("running");
      expect(status.step).to.equal("installing");
      expect(status.finishedAt).to.equal(undefined);
      expect(status.message).to.equal(undefined);
    });

    it("reports interrupted when the status says running but the host service is gone", () => {
      const status = parseOsUpgradeStatus(
        '{"state": "running", "step": "installing", "from": "bullseye", "to": "bookworm", "startedAt": "2026-12-17T10:00:00Z", "finishedAt": "", "message": "", "serviceActive": "false"}'
      );
      expect(status.state).to.equal("interrupted");
    });

    it("keeps failed as failed", () => {
      const status = parseOsUpgradeStatus(
        '{"state": "failed", "step": "switching-sources", "from": "bullseye", "to": "bookworm", "startedAt": "2026-12-17T10:00:00Z", "finishedAt": "2026-12-17T10:01:00Z", "message": "Could not reach the repositories of bookworm. Nothing was changed", "serviceActive": "false"}'
      );
      expect(status.state).to.equal("failed");
      expect(status.message).to.equal("Could not reach the repositories of bookworm. Nothing was changed");
    });
  });

  describe("debianReleaseName", () => {
    it("names known releases and passes unknown ones through", () => {
      expect(debianReleaseName("bullseye")).to.equal("Debian 11 (bullseye)");
      expect(debianReleaseName("trixie")).to.equal("Debian 13 (trixie)");
      expect(debianReleaseName("forky")).to.equal("forky");
    });
  });

  describe("getOsUpgradeTarget", () => {
    const today = new Date(now);
    const bookworm: OsUpgradeCheck = { ...readyCheck, currentCodename: "bookworm", targetCodename: "trixie" };

    it("offers the next release when the current one is end of life", () => {
      expect(getOsUpgradeTarget(readyCheck, today)).to.equal("bookworm");
    });

    it("offers nothing while the current release is still supported", () => {
      expect(getOsUpgradeTarget(bookworm, today)).to.equal(undefined);
      // bookworm stops receiving updates on 2028-06-30
      expect(getOsUpgradeTarget(bookworm, new Date("2028-06-30T12:00:00Z"))).to.equal(undefined);
      expect(getOsUpgradeTarget(bookworm, new Date("2028-07-01T00:00:00Z"))).to.equal("trixie");
    });

    it("always lets an interrupted upgrade finish, even if the host already reports the new release", () => {
      const halfUpgraded = { ...bookworm, targetCodename: "bookworm", resumeTarget: "bookworm" };
      expect(getOsUpgradeTarget(halfUpgraded, today)).to.equal("bookworm");
    });

    it("offers nothing on the latest release, on unknown releases or on other systems", () => {
      expect(getOsUpgradeTarget({ ...readyCheck, currentCodename: "trixie", targetCodename: "" }, today)).to.equal(
        undefined
      );
      expect(getOsUpgradeTarget({ ...readyCheck, currentCodename: "forky", targetCodename: "" }, today)).to.equal(
        undefined
      );
      expect(getOsUpgradeTarget({ ...readyCheck, os: "ubuntu", currentCodename: "focal" }, today)).to.equal(undefined);
    });
  });

  describe("getOsUpgradeRequirements", () => {
    it("passes everything on a healthy host with a recent backup", () => {
      expect(failing(readyCheck)).to.deep.equal([]);
      expect(getOsUpgradeRequirements(readyCheck, oneHourAgo, now)).to.have.length(5);
    });

    it("requires a full backup downloaded in the last 24 hours", () => {
      expect(failing(readyCheck, null)).to.deep.equal(["Full backup downloaded"]);
      expect(failing(readyCheck, now - OS_UPGRADE_BACKUP_MAX_AGE_MS)).to.deep.equal(["Full backup downloaded"]);
      expect(failing(readyCheck, now - OS_UPGRADE_BACKUP_MAX_AGE_MS + 1)).to.deep.equal([]);
    });

    it("requires free space in /, the apt cache and /boot", () => {
      expect(failing({ ...readyCheck, rootFreeMb: 4999 })).to.deep.equal(["Free disk space"]);
      expect(failing({ ...readyCheck, aptCacheFreeMb: 4999 })).to.deep.equal(["Free disk space"]);
      expect(failing({ ...readyCheck, bootFreeMb: 149 })).to.deep.equal(["Free disk space"]);
      expect(failing({ ...readyCheck, rootFreeMb: 5000, aptCacheFreeMb: 5000, bootFreeMb: 150 })).to.deep.equal([]);
    });

    it("requires a healthy package manager with nothing on hold", () => {
      expect(failing({ ...readyCheck, isDpkgHealthy: false })).to.deep.equal(["Package manager healthy"]);

      const held = getOsUpgradeRequirements({ ...readyCheck, heldPackages: ["tar"] }, oneHourAgo, now);
      const requirement = held.find((r) => r.title === "Package manager healthy");
      expect(requirement?.ok).to.equal(false);
      expect(requirement?.message).to.equal("These packages are on hold and block the upgrade: tar");
    });

    it("requires docker installed through apt and the new release reachable", () => {
      expect(failing({ ...readyCheck, isDockerInstalledThroughApt: false })).to.deep.equal([
        "Docker installed through apt"
      ]);
      expect(failing({ ...readyCheck, canReachTargetRepo: false })).to.deep.equal(["New release reachable"]);
    });

    it("has no requirements to resume an interrupted upgrade", () => {
      const interrupted = { ...readyCheck, resumeTarget: "bookworm", rootFreeMb: 10, isDpkgHealthy: false };
      expect(getOsUpgradeRequirements(interrupted, null, now)).to.deep.equal([]);
    });
  });
});
