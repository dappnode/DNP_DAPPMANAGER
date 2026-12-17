import React from "react";
import { Alert } from "react-bootstrap";
import { Link } from "react-router-dom";
import { useApi } from "api";
import SubTitle from "components/SubTitle";
import { docsUrl, externalUrlProps } from "params";
import { pathName, subPaths } from "pages/system/data";

const systemBackupPath = `/${pathName}/${subPaths.backup}`;

/**
 * Warns when the host OS release no longer receives security updates.
 * Renders nothing on a supported or unknown release.
 */
export function HostOsEndOfLife() {
  const endOfLife = useApi.hostOsEndOfLifeGet().data;
  if (!endOfLife) return null;

  return (
    <>
      <SubTitle>Operating system</SubTitle>
      <Alert variant="danger">
        <div className="mb-2">
          <strong>{endOfLife.releaseName} no longer receives security updates.</strong> They stopped in{" "}
          {endOfLife.endOfLifeMonth}. Its Linux kernel ({endOfLife.kernel}) and system packages no longer get fixes for
          new vulnerabilities, so updating the host does not help. This puts this Dappnode and any validator keys on it
          at risk.
        </div>
        <div>
          To stay protected, upgrade the operating system to a supported release or reinstall Dappnode from the latest
          ISO. Reinstalling erases the disk, so first create a full backup in{" "}
          <Link to={systemBackupPath}>System &gt; Backup</Link>: it saves your Dappnode settings, your package
          configuration and important package data such as validator keys, and can be restored on the new install.{" "}
          <a href={docsUrl.install} {...externalUrlProps}>
            Installation guide
          </a>
        </div>
      </Alert>
    </>
  );
}
