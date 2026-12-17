import { getHostInfoMemoized, getHostOsEndOfLife } from "@dappnode/hostscriptsservices";
import { HostOsEndOfLife } from "@dappnode/types";

/**
 * Returns the host OS release if it no longer receives security updates, null otherwise
 */
export async function hostOsEndOfLifeGet(): Promise<HostOsEndOfLife | null> {
  return getHostOsEndOfLife(await getHostInfoMemoized());
}
