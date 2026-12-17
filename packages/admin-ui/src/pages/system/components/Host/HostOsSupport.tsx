import React from "react";
import { Alert } from "react-bootstrap";
import { Link } from "react-router-dom";
import { useApi } from "api";
import { HostOsSupport as HostOsSupportData } from "@dappnode/types";
import Card from "components/Card";
import Ok from "components/Ok";
import ErrorView from "components/ErrorView";
import { docsUrl, externalUrlProps } from "params";
import { pathName, subPaths } from "pages/system/data";
import "./hostOsSupport.scss";

const systemBackupPath = `/${pathName}/${subPaths.backup}`;

function formatMonthYear(date: string): string {
  return new Date(`${date}T00:00:00.000Z`).toLocaleDateString("en-US", {
    month: "long",
    year: "numeric",
    timeZone: "UTC"
  });
}

/**
 * Shows the host OS release and kernel, and warns when the release no longer
 * receives security updates.
 */
export function HostOsSupport() {
  const supportReq = useApi.hostOsSupportGet();

  if (supportReq.data) return <HostOsSupportView support={supportReq.data} />;

  return (
    <Card spacing>
      {supportReq.error ? (
        <ErrorView error={supportReq.error} red hideIcon />
      ) : (
        <Ok loading msg="Checking operating system support..." />
      )}
    </Card>
  );
}

export function HostOsSupportView({ support }: { support: HostOsSupportData }) {
  const release = support.releaseName ?? `${support.os} ${support.versionCodename}`;
  const monthYear = support.endOfLifeDate ? formatMonthYear(support.endOfLifeDate) : undefined;

  return (
    <Card spacing className="host-os-support">
      {support.status === "end-of-life" && (
        <Alert variant="danger">
          <div className="title">No longer receives security updates</div>
          <p>
            {release} stopped receiving security updates{monthYear ? ` in ${monthYear}` : ""}. Its Linux kernel and
            system packages no longer get fixes for new vulnerabilities, so updating the host does not help. This puts
            this Dappnode and any validator keys on it at risk.
          </p>
          <p>
            To stay protected, upgrade the operating system to a supported release or reinstall Dappnode from the latest
            ISO. Reinstalling erases the disk, so first create a full backup in{" "}
            <Link to={systemBackupPath}>System &gt; Backup</Link>: it saves your Dappnode settings, your package
            configuration and important package data such as validator keys, and can be restored on the new install.{" "}
            <a href={docsUrl.install} {...externalUrlProps}>
              Installation guide
            </a>
          </p>
        </Alert>
      )}

      <div className="details">
        <div>
          <strong>Operating system:</strong> {release}
        </div>
        <div>
          <strong>Kernel:</strong> {support.kernel}
        </div>
      </div>

      {support.status === "supported" && monthYear && <Ok ok msg={`Receives security updates until ${monthYear}`} />}
      {support.status === "unknown" && (
        <Ok unknown msg="Dappnode cannot tell whether this release still receives security updates" />
      )}
    </Card>
  );
}
