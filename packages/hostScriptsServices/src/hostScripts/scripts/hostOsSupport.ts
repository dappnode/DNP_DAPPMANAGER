import { HostInfoScript, HostOsSupport } from "@dappnode/types";

interface OsRelease {
  os: string;
  versionCodename: string;
  name: string;
  /** Last day (YYYY-MM-DD, UTC) the release receives free security updates */
  endOfLifeDate: string;
}

/**
 * Last day each OS release receives free security updates, kernel included.
 *
 * - Debian: end of LTS. LTS updates are published in the same security archive that
 *   unattended-upgrades already follows. Source: https://www.debian.org/releases/
 * - Ubuntu: end of standard security maintenance. Later updates need an Ubuntu Pro
 *   subscription. Canonical publishes only the month, so the last day of that month is used.
 *   Source: https://ubuntu.com/about/release-cycle
 *
 * A release missing from this list is reported as "unknown" and never warned about, so add
 * every new release here and keep the old ones.
 */
export const osReleases: OsRelease[] = [
  { os: "debian", versionCodename: "jessie", name: "Debian 8 (jessie)", endOfLifeDate: "2020-06-30" },
  { os: "debian", versionCodename: "stretch", name: "Debian 9 (stretch)", endOfLifeDate: "2022-07-01" },
  { os: "debian", versionCodename: "buster", name: "Debian 10 (buster)", endOfLifeDate: "2024-06-30" },
  { os: "debian", versionCodename: "bullseye", name: "Debian 11 (bullseye)", endOfLifeDate: "2026-08-31" },
  { os: "debian", versionCodename: "bookworm", name: "Debian 12 (bookworm)", endOfLifeDate: "2028-06-30" },
  { os: "debian", versionCodename: "trixie", name: "Debian 13 (trixie)", endOfLifeDate: "2030-06-30" },
  { os: "ubuntu", versionCodename: "xenial", name: "Ubuntu 16.04 LTS (xenial)", endOfLifeDate: "2021-04-30" },
  { os: "ubuntu", versionCodename: "bionic", name: "Ubuntu 18.04 LTS (bionic)", endOfLifeDate: "2023-05-31" },
  { os: "ubuntu", versionCodename: "focal", name: "Ubuntu 20.04 LTS (focal)", endOfLifeDate: "2025-05-31" },
  { os: "ubuntu", versionCodename: "jammy", name: "Ubuntu 22.04 LTS (jammy)", endOfLifeDate: "2027-05-31" },
  { os: "ubuntu", versionCodename: "mantic", name: "Ubuntu 23.10 (mantic)", endOfLifeDate: "2024-07-31" },
  { os: "ubuntu", versionCodename: "noble", name: "Ubuntu 24.04 LTS (noble)", endOfLifeDate: "2029-05-31" },
  { os: "ubuntu", versionCodename: "oracular", name: "Ubuntu 24.10 (oracular)", endOfLifeDate: "2025-07-31" },
  { os: "ubuntu", versionCodename: "plucky", name: "Ubuntu 25.04 (plucky)", endOfLifeDate: "2026-01-31" },
  { os: "ubuntu", versionCodename: "questing", name: "Ubuntu 25.10 (questing)", endOfLifeDate: "2026-07-31" },
  { os: "ubuntu", versionCodename: "resolute", name: "Ubuntu 26.04 LTS (resolute)", endOfLifeDate: "2031-05-31" },
  { os: "ubuntu", versionCodename: "stonking", name: "Ubuntu 26.10 (stonking)", endOfLifeDate: "2027-07-31" }
];

/**
 * Tells whether the host OS release still receives free security updates.
 * A release is supported through the end (UTC) of its last day.
 */
export function getHostOsSupport(
  hostInfo: Pick<HostInfoScript, "os" | "versionCodename" | "kernel">,
  now: Date = new Date()
): HostOsSupport {
  const os = hostInfo.os.toLowerCase().trim();
  const versionCodename = hostInfo.versionCodename.toLowerCase().trim();
  const kernel = hostInfo.kernel.trim();

  const release = osReleases.find((r) => r.os === os && r.versionCodename === versionCodename);
  if (!release) return { status: "unknown", os, versionCodename, kernel };

  const endOfLifeMs = Date.parse(`${release.endOfLifeDate}T23:59:59.999Z`);
  return {
    status: now.getTime() > endOfLifeMs ? "end-of-life" : "supported",
    os,
    versionCodename,
    kernel,
    releaseName: release.name,
    endOfLifeDate: release.endOfLifeDate
  };
}
