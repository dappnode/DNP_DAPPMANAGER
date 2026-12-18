import React from "react";
import { Alert } from "react-bootstrap";
import { Network } from "@dappnode/types";
import { glamsterdamMevBoostDeprecation } from "params";

/** Whether the MEV-Boost column is deprecated on this network because of Glamsterdam. */
export function isMevBoostDeprecated(network: Network): boolean {
  return glamsterdamMevBoostDeprecation[network] !== undefined;
}

/**
 * Explains that MEV-Boost stops affecting block production at Glamsterdam and points to the
 * Staking Brain builder settings. Renders nothing on networks without a scheduled fork.
 */
export function MevBoostForkNotice({ network }: { network: Network }) {
  const deprecation = glamsterdamMevBoostDeprecation[network];
  if (!deprecation) return null;

  return (
    <Alert variant="warning" className="mev-boost-fork-notice">
      <b>Deprecated.</b> From Glamsterdam ({deprecation.forkTime}), MEV-Boost no longer affects block production.
      Builders are set per validator in{" "}
      <a href={deprecation.brainUrl} target="_blank" rel="noopener noreferrer">
        Staking Brain → Builder settings
      </a>
      . Keep your relay selection: Dappnode uses it to prefill the builder settings.
    </Alert>
  );
}
