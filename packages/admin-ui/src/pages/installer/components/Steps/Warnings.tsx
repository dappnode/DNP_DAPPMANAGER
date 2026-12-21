import React from "react";
import Card from "components/Card";
import { RequestedDnp } from "@dappnode/types";
import { Manifest } from "@dappnode/types";
import RenderMarkdown from "components/RenderMarkdown";
import Button from "components/Button";
import { ReleaseType } from "semver";

/**
 * The one warning of the manifest that applies to this install or update, if any:
 * `onInstall` before a first install, and the one for the update type before an update
 */
export function getWarningToShow({
  warnings,
  isInstalled,
  updateType
}: {
  warnings: Manifest["warnings"];
  isInstalled: RequestedDnp["isInstalled"];
  updateType?: ReleaseType | null | "";
}): { title: string; text: string } | null {
  if (!warnings) return null;
  if (!isInstalled) return warnings.onInstall ? { title: "Installation Warning", text: warnings.onInstall } : null;
  if (updateType === "patch" && warnings.onPatchUpdate)
    return { title: "Patch Update Warning", text: warnings.onPatchUpdate };
  if (updateType === "minor" && warnings.onMinorUpdate)
    return { title: "Minor Update Warning", text: warnings.onMinorUpdate };
  if (updateType === "major" && warnings.onMajorUpdate)
    return { title: "Major Update Warning", text: warnings.onMajorUpdate };
  return null;
}

export default function Warnings({
  goNext,
  goBack,
  warnings,
  isInstalled,
  updateType
}: {
  goNext: () => void;
  goBack: () => void;
  warnings: Manifest["warnings"];
  isInstalled: RequestedDnp["isInstalled"];
  updateType?: ReleaseType | null | "";
}) {
  const warning = getWarningToShow({ warnings, isInstalled, updateType });
  if (!warning)
    return (
      <Card>
        <div>No warnings to display</div>
      </Card>
    );

  return (
    <Card>
      <div>
        <div className="card-section-header">
          <span>
            <strong>{warning.title}</strong>
          </span>
        </div>
        <div>
          <RenderMarkdown source={warning.text} />
        </div>
      </div>

      <div className="button-group">
        <Button onClick={goBack}>Back</Button>
        <Button variant="dappnode" onClick={goNext}>
          Next
        </Button>
      </div>
    </Card>
  );
}
