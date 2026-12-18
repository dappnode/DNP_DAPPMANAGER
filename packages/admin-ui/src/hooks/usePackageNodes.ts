import { useEffect } from "react";
import { PackageNodeStatus } from "@dappnode/types";
import { useApi } from "api";

const POLL_INTERVAL_MS = 12 * 1000;

/**
 * Nodes of other chains that installed packages declare with a status report, refreshed like the staking
 * cards. Empty while loading and on error, so the dashboard shows nothing instead of a broken card.
 */
export function usePackageNodes(): PackageNodeStatus[] {
  const { data, revalidate } = useApi.packageNodesStatusGet();

  useEffect(() => {
    const interval = setInterval(revalidate, POLL_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [revalidate]);

  return data ?? [];
}
