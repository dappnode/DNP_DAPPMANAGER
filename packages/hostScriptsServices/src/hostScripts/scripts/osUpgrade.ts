import { OsUpgradeRequirement, OsUpgradeStatus } from "@dappnode/types";
import { runScript } from "../runScripts.js";
import { getHostOsEndOfLife, osReleases } from "./hostOsEndOfLife.js";

/** The upgrade only starts with a full backup downloaded this recently */
export const OS_UPGRADE_BACKUP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Facts collected on the host by `os_upgrade.sh --check` */
export interface OsUpgradeCheck {
  os: string;
  currentCodename: string;
  /** Next major release, or the one an interrupted upgrade must resume. Empty if there is none */
  targetCodename: string;
  /** Set when the apt sources were already switched by an upgrade that did not finish */
  resumeTarget: string;
  rootFreeMb: number;
  aptCacheFreeMb: number;
  bootFreeMb: number;
  minRootFreeMb: number;
  minBootFreeMb: number;
  isDockerInstalledThroughApt: boolean;
  isDpkgHealthy: boolean;
  heldPackages: string[];
  canReachTargetRepo: boolean;
  thirdPartySources: number;
}

export async function osUpgradeCheck(): Promise<OsUpgradeCheck> {
  return parseOsUpgradeCheck(await runScript("os_upgrade.sh", "-- --check"));
}

export async function osUpgradeStatus(): Promise<OsUpgradeStatus> {
  return parseOsUpgradeStatus(await runScript("os_upgrade.sh", "-- --status"));
}

/** The script prints every value as a string */
export function parseOsUpgradeCheck(output: string): OsUpgradeCheck {
  const check = JSON.parse(output);
  return {
    os: check.os,
    currentCodename: check.currentCodename,
    targetCodename: check.targetCodename,
    resumeTarget: check.resumeTarget,
    rootFreeMb: Number(check.rootFreeMb),
    aptCacheFreeMb: Number(check.aptCacheFreeMb),
    bootFreeMb: Number(check.bootFreeMb),
    minRootFreeMb: Number(check.minRootFreeMb),
    minBootFreeMb: Number(check.minBootFreeMb),
    isDockerInstalledThroughApt: check.isDockerInstalledThroughApt === "true",
    isDpkgHealthy: check.isDpkgHealthy === "true",
    heldPackages: check.heldPackages ? check.heldPackages.split(" ") : [],
    canReachTargetRepo: check.canReachTargetRepo === "true",
    thirdPartySources: Number(check.thirdPartySources)
  };
}

export function parseOsUpgradeStatus(output: string): OsUpgradeStatus {
  const status = JSON.parse(output);
  if (status.state === "none") return { state: "none" };
  return {
    // The script still says "running" if the host went down in the middle of the upgrade
    state: status.state === "running" && status.serviceActive !== "true" ? "interrupted" : status.state,
    step: status.step,
    from: debianReleaseName(status.from),
    to: debianReleaseName(status.to),
    startedAt: status.startedAt,
    finishedAt: status.finishedAt || undefined,
    message: status.message || undefined
  };
}

/** "bullseye" -> "Debian 11 (bullseye)" */
export function debianReleaseName(codename: string): string {
  return osReleases.find((r) => r.os === "debian" && r.versionCodename === codename)?.name ?? codename;
}

/**
 * Release the host can be upgraded to, as a codename. The upgrade is only offered
 * when the current release no longer receives security updates, or to finish an
 * upgrade that stopped half way.
 */
export function getOsUpgradeTarget(check: OsUpgradeCheck, now: Date = new Date()): string | undefined {
  if (check.os !== "debian" || !check.targetCodename) return undefined;
  if (check.resumeTarget) return check.targetCodename;

  const isEndOfLife =
    getHostOsEndOfLife({ os: check.os, versionCodename: check.currentCodename, kernel: "" }, now) !== null;
  return isEndOfLife ? check.targetCodename : undefined;
}

/**
 * What must hold before a new upgrade can start. An interrupted upgrade has no
 * requirements: the host is half upgraded and the only way out is to finish it.
 */
export function getOsUpgradeRequirements(
  check: OsUpgradeCheck,
  lastBackupDownloadedAt: number | null,
  now: number = Date.now()
): OsUpgradeRequirement[] {
  if (check.resumeTarget) return [];

  const hasRecentBackup =
    lastBackupDownloadedAt !== null && now - lastBackupDownloadedAt < OS_UPGRADE_BACKUP_MAX_AGE_MS;
  const hasDiskSpace =
    check.rootFreeMb >= check.minRootFreeMb &&
    check.aptCacheFreeMb >= check.minRootFreeMb &&
    check.bootFreeMb >= check.minBootFreeMb;
  const toGb = (mb: number): string => (mb / 1000).toFixed(1);

  return [
    {
      title: "Full backup downloaded",
      ok: hasRecentBackup,
      message: hasRecentBackup
        ? "A full backup was downloaded in the last 24 hours"
        : "Create and download a full backup first. It is your way back if the upgrade fails"
    },
    {
      title: "Free disk space",
      ok: hasDiskSpace,
      message: hasDiskSpace
        ? `${toGb(Math.min(check.rootFreeMb, check.aptCacheFreeMb))} GB free`
        : `${toGb(Math.min(check.rootFreeMb, check.aptCacheFreeMb))} GB free and ${check.bootFreeMb} MB free in /boot. The upgrade needs ${toGb(check.minRootFreeMb)} GB and ${check.minBootFreeMb} MB in /boot`
    },
    {
      title: "Package manager healthy",
      ok: check.isDpkgHealthy && check.heldPackages.length === 0,
      message: !check.isDpkgHealthy
        ? "Some packages are not fully installed. Run 'Update and upgrade' first"
        : check.heldPackages.length > 0
          ? `These packages are on hold and block the upgrade: ${check.heldPackages.join(", ")}`
          : "No broken or held packages"
    },
    {
      title: "Docker installed through apt",
      ok: check.isDockerInstalledThroughApt,
      message: check.isDockerInstalledThroughApt
        ? "Docker will be upgraded together with the system"
        : "Run 'Docker update' first, so Docker is upgraded together with the system"
    },
    {
      title: "New release reachable",
      ok: check.canReachTargetRepo,
      message: check.canReachTargetRepo
        ? `The repositories of ${debianReleaseName(check.targetCodename)} answer`
        : `Could not reach the repositories of ${debianReleaseName(check.targetCodename)}. Check the internet connection`
    }
  ];
}
