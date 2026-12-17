import React from "react";
import { Alert } from "react-bootstrap";
import { Link } from "react-router-dom";
import { useApi } from "api";
import { docsUrl, externalUrlProps } from "params";
import { pathName, subPaths } from "pages/system/data";

const systemBackupPath = `/${pathName}/${subPaths.backup}`;
const systemHostPath = `/${pathName}/${subPaths.host}`;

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
      <div className="mb-2">
        Your Dappnode is based on {endOfLife.releaseName}, the Linux operating system that runs underneath it. Its
        security updates stopped in {endOfLife.endOfLifeMonth}, so the Linux kernel ({endOfLife.kernel}) and system
        packages no longer get fixes for new vulnerabilities. This puts this Dappnode and any validator keys on it at
        risk.
      </div>
      <div>
        The best way to update is to reinstall Dappnode from scratch: create a full backup in{" "}
        <Link to={systemBackupPath}>System &gt; Backup</Link>, install the latest Dappnode from the ISO (this erases the
        disk), and restore the backup.{" "}
        <a href={docsUrl.install} {...externalUrlProps}>
          Installation guide
        </a>
        {endOfLife.canUpgradeInPlace && (
          <>
            . If you cannot reinstall, you can upgrade the operating system without reinstalling in{" "}
            <Link to={systemHostPath}>System &gt; Host</Link>.
          </>
        )}
      </div>
    </Alert>
  );
}
