import React, { useEffect, useState } from "react";
import { Alert } from "react-bootstrap";
import { Network } from "@dappnode/types";
import { brainBuilderSettingsUrl, glamsterdamForkTimeMs } from "params";

// setTimeout fires immediately for delays above 2^31-1 ms (~24.8 days)
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/**
 * Whether Glamsterdam is active on the network, re-rendering at the activation time so an open
 * page switches without a reload. Networks without a scheduled fork return false.
 */
export function useIsGlamsterdamActive(network: Network): boolean {
  const forkTimeMs = glamsterdamForkTimeMs[network];
  const [isActive, setIsActive] = useState(() => forkTimeMs !== undefined && Date.now() >= forkTimeMs);

  useEffect(() => {
    if (forkTimeMs === undefined) return setIsActive(false);
    const remainingMs = forkTimeMs - Date.now();
    if (remainingMs <= 0) return setIsActive(true);
    setIsActive(false);
    if (remainingMs > MAX_TIMEOUT_MS) return;
    const timeout = setTimeout(() => setIsActive(true), remainingMs);
    return () => clearTimeout(timeout);
  }, [forkTimeMs]);

  return isActive;
}

function formatForkTime(forkTimeMs: number): string {
  return new Date(forkTimeMs).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "UTC",
    timeZoneName: "short"
  });
}

/**
 * Explains that MEV-Boost stops affecting block production at Glamsterdam and points to the
 * Staking Brain builder settings. Renders nothing on networks without a scheduled fork.
 */
export function MevBoostForkNotice({ network, isActive }: { network: Network; isActive: boolean }) {
  const forkTimeMs = glamsterdamForkTimeMs[network];
  const brainUrl = brainBuilderSettingsUrl[network];
  if (forkTimeMs === undefined || !brainUrl) return null;

  const builderSettingsLink = (
    <a href={brainUrl} target="_blank" rel="noopener noreferrer">
      Staking Brain → Builder settings
    </a>
  );

  return (
    <Alert variant={isActive ? "secondary" : "warning"} className="mev-boost-fork-notice">
      {isActive ? (
        <>
          <b>Deprecated since Glamsterdam.</b> MEV-Boost no longer affects block production. Builders are set per
          validator in {builderSettingsLink}. Leave this setting as it is for now; a later update removes it.
        </>
      ) : (
        <>
          <b>Stops having any effect at Glamsterdam ({formatForkTime(forkTimeMs)}).</b> From then on, builders are set
          per validator in {builderSettingsLink}. Keep your relay selection: Dappnode uses it to prefill the builder
          settings.
        </>
      )}
    </Alert>
  );
}
