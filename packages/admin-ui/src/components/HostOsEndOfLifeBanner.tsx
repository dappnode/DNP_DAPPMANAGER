import React from "react";
import { Alert } from "react-bootstrap";
import { Link } from "react-router-dom";
import { useApi } from "api";
import { docsUrl, externalUrlProps } from "params";
import { pathName, subPaths } from "pages/system/data";

const systemBackupPath = `/${pathName}/${subPaths.backup}`;

/**
 * Red banner shown on every page while the host OS release no longer receives
 * security updates. It cannot be dismissed. Renders nothing on a supported or
 * unknown release.
 */
export function HostOsEndOfLifeBanner() {
  const endOfLife = useApi.hostOsEndOfLifeGet().data;
  if (!endOfLife) return null;

  return (
    <Alert variant="danger" className="mt-4">
      <Alert.Heading>{endOfLife.releaseName} no longer receives security updates</Alert.Heading>
      <div>
        Its security updates stopped in {endOfLife.endOfLifeMonth}. The Linux kernel ({endOfLife.kernel}) and system
        packages no longer get fixes for new vulnerabilities, which puts this Dappnode and any validator keys on it at
        risk. To stay protected, upgrade the operating system to a supported release or reinstall Dappnode from the
        latest ISO. Reinstalling erases the disk, so first create a full backup in{" "}
        <Link to={systemBackupPath}>System &gt; Backup</Link>, which can be restored on the new install.{" "}
        <a href={docsUrl.install} {...externalUrlProps}>
          Installation guide
        </a>
      </div>
    </Alert>
  );
}
