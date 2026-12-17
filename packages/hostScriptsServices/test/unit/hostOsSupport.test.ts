import "mocha";
import { expect } from "chai";
import { getHostOsSupport, osReleases } from "../../src/hostScripts/scripts/hostOsSupport.js";

const kernel = "5.10.0-46-amd64";

describe("hostScripts > hostOsSupport", () => {
  describe("getHostOsSupport", () => {
    it("reports an end-of-life release with its name and date", () => {
      const support = getHostOsSupport(
        { os: "debian", versionCodename: "bullseye", kernel },
        new Date("2026-12-17T12:00:00Z")
      );

      expect(support).to.deep.equal({
        status: "end-of-life",
        os: "debian",
        versionCodename: "bullseye",
        kernel,
        releaseName: "Debian 11 (bullseye)",
        endOfLifeDate: "2026-08-31"
      });
    });

    it("reports a supported release with its name and date", () => {
      const support = getHostOsSupport(
        { os: "debian", versionCodename: "bookworm", kernel: "6.1.0-50-amd64" },
        new Date("2026-12-17T12:00:00Z")
      );

      expect(support).to.deep.equal({
        status: "supported",
        os: "debian",
        versionCodename: "bookworm",
        kernel: "6.1.0-50-amd64",
        releaseName: "Debian 12 (bookworm)",
        endOfLifeDate: "2028-06-30"
      });
    });

    it("keeps a release supported through the end of its last day (UTC)", () => {
      const host = { os: "debian", versionCodename: "bullseye", kernel };

      expect(getHostOsSupport(host, new Date("2026-08-31T00:00:00.000Z")).status).to.equal("supported");
      expect(getHostOsSupport(host, new Date("2026-08-31T23:59:59.999Z")).status).to.equal("supported");
      expect(getHostOsSupport(host, new Date("2026-09-01T00:00:00.000Z")).status).to.equal("end-of-life");
    });

    it("judges Ubuntu by the end of standard security maintenance", () => {
      const now = new Date("2026-12-17T12:00:00Z");
      const status = (versionCodename: string) =>
        getHostOsSupport({ os: "ubuntu", versionCodename, kernel: "6.8.0-155-generic" }, now).status;

      expect(status("focal")).to.equal("end-of-life");
      expect(status("jammy")).to.equal("supported");
      expect(status("noble")).to.equal("supported");
      expect(status("resolute")).to.equal("supported");
    });

    it("normalizes case and whitespace of the host values", () => {
      const support = getHostOsSupport(
        { os: " Debian ", versionCodename: " Bullseye\n", kernel: ` ${kernel}\n` },
        new Date("2026-12-17T12:00:00Z")
      );

      expect(support.status).to.equal("end-of-life");
      expect(support.os).to.equal("debian");
      expect(support.versionCodename).to.equal("bullseye");
      expect(support.kernel).to.equal(kernel);
    });

    it("reports unknown, without name or date, for releases missing from the list", () => {
      const now = new Date("2026-12-17T12:00:00Z");
      const unknownHosts = [
        { os: "debian", versionCodename: "n/a", kernel: "5.9.0-1-amd64" },
        { os: "debian", versionCodename: "forky", kernel: "6.17.10+deb14-amd64" },
        { os: "debian", versionCodename: "", kernel },
        // Same codename as an Ubuntu release, but another distribution with its own kernel
        { os: "pop", versionCodename: "noble", kernel: "7.1.5-76070105-generic" },
        // Must not match properties inherited from Object
        { os: "debian", versionCodename: "constructor", kernel },
        { os: "constructor", versionCodename: "bullseye", kernel }
      ];

      for (const host of unknownHosts) {
        expect(getHostOsSupport(host, now), JSON.stringify(host)).to.deep.equal({
          status: "unknown",
          os: host.os,
          versionCodename: host.versionCodename,
          kernel: host.kernel
        });
      }
    });

    it("uses the current time by default", () => {
      // jessie ended in 2020 and trixie ends in 2030, so this holds whenever the test runs before then
      expect(getHostOsSupport({ os: "debian", versionCodename: "jessie", kernel }).status).to.equal("end-of-life");
    });
  });

  describe("osReleases", () => {
    it("has a valid calendar date for every release", () => {
      for (const release of osReleases) {
        expect(release.endOfLifeDate, release.name).to.match(/^\d{4}-\d{2}-\d{2}$/);
        const parsed = new Date(`${release.endOfLifeDate}T00:00:00.000Z`);
        expect(Number.isNaN(parsed.getTime()), release.name).to.equal(false);
        // Rejects dates such as 2026-02-31, which Date would silently roll over
        expect(parsed.toISOString().slice(0, 10), release.name).to.equal(release.endOfLifeDate);
      }
    });

    it("lists each release once, in lowercase", () => {
      const keys = osReleases.map((r) => `${r.os}/${r.versionCodename}`);

      expect(new Set(keys).size).to.equal(keys.length);
      for (const key of keys) expect(key).to.equal(key.toLowerCase().trim());
    });

    it("names every release with its codename", () => {
      for (const release of osReleases) expect(release.name).to.contain(`(${release.versionCodename})`);
    });
  });
});
