import { HostInfoScript, HostOsEndOfLife } from "@dappnode/types";

/**
 * Last day each OS release receives free security updates, kernel included.
 *
 * - Debian: end of LTS, from https://www.debian.org/releases/
 * - Ubuntu: end of standard security maintenance, from https://ubuntu.com/about/release-cycle
 *   Canonical publishes only the month, so the last day of that month is used.
 *
 * Dates still in the future are announcements and can move: check them when adding a release.
 * A release missing from this list is never warned about.
 */
export const osReleases = [
  { os: "debian", versionCodename: "buster", name: "Debian 10 (buster)", endOfLifeDate: "2024-06-30" },
  { os: "debian", versionCodename: "bullseye", name: "Debian 11 (bullseye)", endOfLifeDate: "2026-08-31" },
  { os: "debian", versionCodename: "bookworm", name: "Debian 12 (bookworm)", endOfLifeDate: "2028-06-30" },
  { os: "debian", versionCodename: "trixie", name: "Debian 13 (trixie)", endOfLifeDate: "2030-06-30" },
  { os: "ubuntu", versionCodename: "focal", name: "Ubuntu 20.04 LTS (focal)", endOfLifeDate: "2025-05-31" },
  { os: "ubuntu", versionCodename: "jammy", name: "Ubuntu 22.04 LTS (jammy)", endOfLifeDate: "2027-05-31" },
  { os: "ubuntu", versionCodename: "noble", name: "Ubuntu 24.04 LTS (noble)", endOfLifeDate: "2029-05-31" },
  { os: "ubuntu", versionCodename: "resolute", name: "Ubuntu 26.04 LTS (resolute)", endOfLifeDate: "2031-05-31" }
];

/**
 * Debian releases that hostScripts/os_upgrade.sh can upgrade to the next one.
 * Must match the releases listed in its next_codename function
 */
export const inPlaceUpgradeFrom = ["bullseye", "bookworm"];

/**
 * Returns the host OS release if it no longer receives security updates.
 * Returns null if it still does, or if the release is not in the list.
 */
export function getHostOsEndOfLife(
  hostInfo: Pick<HostInfoScript, "os" | "versionCodename" | "kernel">,
  now: Date = new Date()
): HostOsEndOfLife | null {
  const release = osReleases.find((r) => r.os === hostInfo.os && r.versionCodename === hostInfo.versionCodename);
  if (!release) return null;

  // The release is supported through the end (UTC) of its last day
  const isEndOfLife = now.getTime() > Date.parse(`${release.endOfLifeDate}T23:59:59.999Z`);
  if (!isEndOfLife) return null;

  return {
    releaseName: release.name,
    endOfLifeMonth: formatMonth(release.endOfLifeDate),
    kernel: hostInfo.kernel,
    canUpgradeInPlace: release.os === "debian" && inPlaceUpgradeFrom.includes(release.versionCodename)
  };
}

/** "2026-08-31" -> "August 2026" */
function formatMonth(date: string): string {
  return new Date(`${date}T00:00:00.000Z`).toLocaleDateString("en-US", {
    month: "long",
    year: "numeric",
    timeZone: "UTC"
  });
}
