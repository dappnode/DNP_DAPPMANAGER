import * as db from "@dappnode/db";
import {
  debianReleaseName,
  getOsUpgradeRequirements,
  getOsUpgradeTarget,
  osUpgradeCheck,
  osUpgradeService,
  osUpgradeStatus
} from "@dappnode/hostscriptsservices";
import { OsUpgradeInfo } from "@dappnode/types";

/**
 * Returns whether the host OS can be upgraded in place to its next major release,
 * what is missing to start, and the state of the last upgrade.
 * The upgrade is only offered once the current release is end of life
 */
export async function osUpgradeInfoGet(): Promise<OsUpgradeInfo> {
  const [check, status] = await Promise.all([osUpgradeCheck(), osUpgradeStatus()]);
  const requirements = getOsUpgradeRequirements(check, db.fullBackupLastDownloadedAt.get());
  const target = getOsUpgradeTarget(check);

  return {
    currentRelease: debianReleaseName(check.currentCodename),
    targetRelease: target ? debianReleaseName(target) : undefined,
    isResume: check.resumeTarget !== "",
    requirements,
    warnings:
      check.thirdPartySources > 0
        ? [
            `This host has ${check.thirdPartySources} software source(s) that Dappnode did not add. The upgrade stops before changing anything if one of them does not offer the new release.`
          ]
        : [],
    canStart: target !== undefined && status.state !== "running" && requirements.every((requirement) => requirement.ok),
    status
  };
}

/**
 * Starts the in-place upgrade of the host OS to its next major release.
 * The requirements are checked again here, not only in the UI
 */
export async function osUpgradeStart(): Promise<void> {
  const info = await osUpgradeInfoGet();
  if (info.status.state === "running") throw Error("An operating system upgrade is already running");
  if (!info.targetRelease)
    throw Error("This host cannot be upgraded: its release is still supported or has no newer one");
  if (!info.canStart) {
    const missing = info.requirements.filter((requirement) => !requirement.ok).map((requirement) => requirement.title);
    throw Error(`The operating system upgrade cannot start. Missing: ${missing.join(", ")}`);
  }
  await osUpgradeService();
}
