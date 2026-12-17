import { getHostInfoMemoized, getHostOsSupport } from "@dappnode/hostscriptsservices";
import { HostOsSupport } from "@dappnode/types";

/**
 * Returns whether the host OS release still receives free security updates
 */
export async function hostOsSupportGet(): Promise<HostOsSupport> {
  return getHostOsSupport(await getHostInfoMemoized());
}
