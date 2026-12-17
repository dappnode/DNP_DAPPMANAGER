import "mocha";
import { expect } from "chai";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { getHostOsEndOfLife, inPlaceUpgradeFrom, osReleases } from "../../src/hostScripts/scripts/hostOsEndOfLife.js";

const now = new Date("2026-12-17T12:00:00Z");

describe("hostScripts > hostOsEndOfLife", () => {
  describe("getHostOsEndOfLife", () => {
    it("returns the release, the month it ended and the kernel when the release is end of life", () => {
      const host = { os: "debian", versionCodename: "bullseye", kernel: "5.10.0-46-amd64" };

      expect(getHostOsEndOfLife(host, now)).to.deep.equal({
        releaseName: "Debian 11 (bullseye)",
        endOfLifeMonth: "August 2026",
        kernel: "5.10.0-46-amd64",
        canUpgradeInPlace: true
      });
    });

    it("only offers the in-place upgrade where the upgrade script supports it", () => {
      const canUpgrade = (os: string, versionCodename: string) =>
        getHostOsEndOfLife({ os, versionCodename, kernel: "any" }, new Date("2032-01-01T00:00:00Z"))?.canUpgradeInPlace;

      expect(canUpgrade("debian", "bullseye")).to.equal(true);
      expect(canUpgrade("debian", "bookworm")).to.equal(true);
      // Debian 10 would need two upgrades to reach a supported release, Debian 13 has no newer one
      expect(canUpgrade("debian", "buster")).to.equal(false);
      expect(canUpgrade("debian", "trixie")).to.equal(false);
      expect(canUpgrade("ubuntu", "focal")).to.equal(false);
    });

    it("names the month of the last day, whatever the machine's time zone", () => {
      const month = (versionCodename: string, os = "debian") =>
        getHostOsEndOfLife({ os, versionCodename, kernel: "any" }, now)?.endOfLifeMonth;

      expect(month("buster")).to.equal("June 2024");
      expect(month("focal", "ubuntu")).to.equal("May 2025");
    });

    it("returns null for every release that is still supported", () => {
      const supported = [
        { os: "debian", versionCodename: "bookworm", kernel: "6.1.0-50-amd64" },
        { os: "debian", versionCodename: "trixie", kernel: "6.12.121+deb13-amd64" },
        { os: "ubuntu", versionCodename: "jammy", kernel: "5.15.0-204-generic" },
        { os: "ubuntu", versionCodename: "noble", kernel: "6.8.0-155-generic" },
        { os: "ubuntu", versionCodename: "resolute", kernel: "7.0.0-48-generic" }
      ];

      for (const host of supported) expect(getHostOsEndOfLife(host, now), host.versionCodename).to.equal(null);
    });

    it("reports the releases that already ended", () => {
      const ended = [
        { os: "debian", versionCodename: "buster", kernel: "4.19.0-16-amd64" },
        { os: "ubuntu", versionCodename: "focal", kernel: "5.4.0-216-generic" }
      ];

      for (const host of ended) expect(getHostOsEndOfLife(host, now), host.versionCodename).to.not.equal(null);
    });

    it("keeps a release supported through the end of its last day (UTC)", () => {
      const host = { os: "debian", versionCodename: "bullseye", kernel: "5.10.0-46-amd64" };

      expect(getHostOsEndOfLife(host, new Date("2026-08-31T00:00:00.000Z"))).to.equal(null);
      expect(getHostOsEndOfLife(host, new Date("2026-08-31T23:59:59.999Z"))).to.equal(null);
      expect(getHostOsEndOfLife(host, new Date("2026-09-01T00:00:00.000Z"))).to.not.equal(null);
    });

    it("returns null for releases missing from the list", () => {
      const unknown = [
        { os: "debian", versionCodename: "n/a", kernel: "5.9.0-1-amd64" },
        { os: "debian", versionCodename: "forky", kernel: "6.17.10+deb14-amd64" },
        { os: "debian", versionCodename: "", kernel: "5.10.0-46-amd64" },
        // Same codename as an Ubuntu release, but another distribution with its own kernel
        { os: "pop", versionCodename: "noble", kernel: "7.1.5-76070105-generic" }
      ];

      for (const host of unknown) expect(getHostOsEndOfLife(host, now), JSON.stringify(host)).to.equal(null);
    });

    it("uses the current time by default", () => {
      // buster ended in 2024, so this holds whenever the test runs
      const host = { os: "debian", versionCodename: "buster", kernel: "4.19.0-16-amd64" };

      expect(getHostOsEndOfLife(host)).to.not.equal(null);
    });
  });

  describe("inPlaceUpgradeFrom", () => {
    it("lists exactly the releases os_upgrade.sh knows how to upgrade", () => {
      const dir = path.dirname(fileURLToPath(import.meta.url));
      const script = fs.readFileSync(path.join(dir, "../../hostScripts/os_upgrade.sh"), "utf8");
      const nextCodename = script.slice(script.indexOf("next_codename() {"), script.indexOf("release_name() {"));
      const fromScript = [...nextCodename.matchAll(/^\s+([a-z]+)\) echo "[a-z]+" ;;$/gm)].map((m) => m[1]);

      expect(fromScript).to.have.length.greaterThan(0);
      expect(fromScript).to.deep.equal(inPlaceUpgradeFrom);
    });
  });

  describe("osReleases", () => {
    it("has a valid calendar date for every release", () => {
      for (const release of osReleases) {
        const parsed = new Date(`${release.endOfLifeDate}T00:00:00.000Z`);
        expect(Number.isNaN(parsed.getTime()), release.name).to.equal(false);
        // Rejects dates such as 2026-02-31, which Date would silently roll over
        expect(parsed.toISOString().slice(0, 10), release.name).to.equal(release.endOfLifeDate);
      }
    });

    it("lists each release once, in the lowercase form the host reports", () => {
      const keys = osReleases.map((r) => `${r.os}/${r.versionCodename}`);

      expect(new Set(keys).size).to.equal(keys.length);
      for (const key of keys) expect(key).to.equal(key.toLowerCase().trim());
    });
  });
});
