import React, { useEffect, useRef, useState } from "react";
import { Alert } from "react-bootstrap";
import { api, useApi } from "api";
import { OsUpgradeInfo, OsUpgradeRequirement } from "@dappnode/types";
import SubTitle from "components/SubTitle";
import Card from "components/Card";
import Button from "components/Button";
import Ok from "components/Ok";
import { confirmPromise } from "components/ConfirmDialog";
import { withToastNoThrow } from "components/toast/Toast";
import HorizontalStepper from "pages/installer/components/HorizontalStepper";
import { FullBackupCreate } from "pages/system/components/Backup";
import "./osUpgrade.scss";

const POLL_INTERVAL_MS = 15 * 1000;
const RESULT_VISIBLE_MS = 7 * 24 * 60 * 60 * 1000;
const steps = ["Before you start", "Back up", "Upgrade"];
const backupRequirementTitle = "Full backup downloaded";

const runningStepLabels: Record<string, string> = {
  preparing: "Checking the system",
  "updating-current-release": "Updating the current release",
  "switching-sources": "Switching to the new release",
  downloading: "Downloading the new packages",
  installing: "Installing the new packages. Do not power off the Dappnode",
  cleaning: "Cleaning up",
  verifying: "Verifying the upgrade",
  done: "Rebooting"
};

/**
 * Wizard to upgrade the host OS in place to its next major release.
 * It is only offered when the current release is end of life. Otherwise it
 * renders nothing, except for the result of an upgrade that ran recently.
 */
export function OsUpgrade() {
  const infoReq = useApi.osUpgradeInfoGet();

  // Follows the upgrade while it runs, and notices when the backup has been downloaded
  useEffect(() => {
    const interval = setInterval(() => infoReq.revalidate(), POLL_INTERVAL_MS);
    return () => clearInterval(interval);
  }, []);

  const info = infoReq.data;
  if (!info) return null;
  if (!info.targetRelease && !hasRecentResult(info)) return null;

  return (
    <>
      <SubTitle>Operating system upgrade</SubTitle>
      <Card spacing className="os-upgrade">
        <OsUpgradeWizard info={info} onRefresh={() => infoReq.revalidate()} />
      </Card>
    </>
  );
}

export function OsUpgradeWizard({ info, onRefresh }: { info: OsUpgradeInfo; onRefresh: () => void }) {
  // An interrupted upgrade goes straight to the last step: there is nothing to prepare
  const [step, setStep] = useState(info.isResume ? 2 : 0);
  const { status, targetRelease } = info;

  // Offers to start as soon as the last requirement passes while the user is past the
  // first step, typically when the backup download is noticed. Not on arrival: a backup
  // downloaded earlier must not open a popup just for visiting the page
  const wasReady = useRef(info.canStart);
  useEffect(() => {
    const becameReady = info.canStart && !wasReady.current;
    wasReady.current = info.canStart;
    if (becameReady && step > 0 && !info.isResume) {
      setStep(2);
      startUpgrade(info, onRefresh, true);
    }
  }, [info.canStart]);

  if (status.state === "running") {
    return (
      <>
        <Ok loading msg={`Upgrading ${status.from} to ${status.to}`} />
        <p className="os-upgrade-step">{runningStepLabels[status.step ?? ""] ?? status.step}</p>
        <Alert variant="warning">
          Keep the Dappnode powered on. Its packages stop while Docker restarts, this page may stop answering for a
          while, and the Dappnode reboots by itself at the end.
        </Alert>
      </>
    );
  }

  return (
    <>
      <LastUpgradeNotice info={info} />

      {targetRelease && (
        <>
          <HorizontalStepper routes={steps} currentIndex={step} />

          {step === 0 && (
            <>
              <Alert variant="warning">
                <p>
                  {info.currentRelease} no longer receives security updates. This upgrades the operating system
                  underneath Dappnode to {targetRelease}, without reinstalling.{" "}
                  <strong>Reinstalling Dappnode from scratch is the safer way to update.</strong> Use this upgrade only
                  if you cannot reinstall.
                </p>
                <ul className="mb-0">
                  <li>It can take up to an hour. Your packages, validators included, stop during part of it.</li>
                  <li>The Dappnode reboots by itself at the end.</li>
                  <li>
                    It cannot be undone. If it fails half way, you may need a screen and a keyboard on the machine, or
                    to reinstall and restore your backup.
                  </li>
                  <li>Do not power off the Dappnode while it runs.</li>
                </ul>
              </Alert>
              <Button variant="dappnode" onClick={() => setStep(1)}>
                Continue
              </Button>
            </>
          )}

          {step === 1 && (
            <>
              <p>
                Create a full backup and download it. The upgrade only unlocks once the file has been downloaded from
                this Dappnode. When asked about your validators, choose <strong>Pause and copy</strong>: they keep
                validating here after the backup.
              </p>
              <FullBackupCreate />
              <RequirementList
                requirements={info.requirements.filter((requirement) => requirement.title === backupRequirementTitle)}
              />
              <div className="os-upgrade-buttons">
                <Button onClick={() => setStep(0)}>Back</Button>
                <Button onClick={onRefresh}>Check again</Button>
                <Button variant="dappnode" disabled={!hasBackup(info)} onClick={() => setStep(2)}>
                  Continue
                </Button>
              </div>
            </>
          )}

          {step === 2 && (
            <>
              <RequirementList requirements={info.requirements} />
              {info.warnings.map((warning) => (
                <Alert key={warning} variant="warning">
                  {warning}
                </Alert>
              ))}
              <div className="os-upgrade-buttons">
                {!info.isResume && <Button onClick={() => setStep(1)}>Back</Button>}
                <Button onClick={onRefresh}>Check again</Button>
                <Button variant="danger" disabled={!info.canStart} onClick={() => startUpgrade(info, onRefresh)}>
                  {info.isResume ? `Resume the upgrade to ${targetRelease}` : `Upgrade to ${targetRelease}`}
                </Button>
              </div>
            </>
          )}
        </>
      )}
    </>
  );
}

/** Without an upgrade to offer, the result of the last one is worth showing for a week */
function hasRecentResult({ status }: OsUpgradeInfo): boolean {
  if (status.state === "none") return false;
  if (status.state !== "success" || !status.finishedAt) return true;
  return Date.now() - Date.parse(status.finishedAt) < RESULT_VISIBLE_MS;
}

function hasBackup(info: OsUpgradeInfo): boolean {
  return info.requirements.some((requirement) => requirement.title === backupRequirementTitle && requirement.ok);
}

const upgradeWarning =
  "Your packages will stop for a while and the Dappnode will reboot by itself. This cannot be undone. Do not power off the Dappnode until it is back.";

/**
 * Asks for confirmation and starts the upgrade.
 * @param justBecameReady the popup opened by itself because the last requirement passed
 */
async function startUpgrade(info: OsUpgradeInfo, onRefresh: () => void, justBecameReady = false): Promise<void> {
  await confirmPromise({
    title: justBecameReady
      ? `Everything is ready to upgrade to ${info.targetRelease}`
      : `Upgrading to ${info.targetRelease}`,
    text: justBecameReady
      ? `The full backup has been downloaded and every check passes. ${upgradeWarning}`
      : upgradeWarning,
    label: info.isResume ? "Resume upgrade" : justBecameReady ? "Upgrade now" : "Upgrade",
    variant: "danger"
  });

  await withToastNoThrow(() => api.osUpgradeStart(), {
    message: "Starting the operating system upgrade...",
    onSuccess: "Operating system upgrade started"
  });
  onRefresh();
}

function RequirementList({ requirements }: { requirements: OsUpgradeRequirement[] }) {
  return (
    <div className="os-upgrade-requirements">
      {requirements.map((requirement) => (
        <Ok key={requirement.title} title={requirement.title} msg={requirement.message} ok={requirement.ok} />
      ))}
    </div>
  );
}

/** Result of the last upgrade, if one ran */
function LastUpgradeNotice({ info }: { info: OsUpgradeInfo }) {
  const { status } = info;

  if (status.state === "success") {
    return <Alert variant="success">{status.message}.</Alert>;
  }

  if (status.state === "interrupted") {
    return (
      <Alert variant="danger">
        The upgrade to {status.to} was interrupted while the Dappnode was down. The operating system may be half
        upgraded: resume the upgrade now.
      </Alert>
    );
  }

  if (status.state === "failed") {
    return (
      <Alert variant="danger">
        <div>
          <strong>The upgrade to {status.to} failed.</strong> {status.message}.
        </div>
        <div>
          {info.isResume
            ? "The operating system is half upgraded: resume the upgrade now."
            : "You can try again once the problem is solved."}{" "}
          The full log is on the Dappnode at <code>/usr/src/dappnode/logs/os_upgrade.log</code>.
        </div>
      </Alert>
    );
  }

  return null;
}
