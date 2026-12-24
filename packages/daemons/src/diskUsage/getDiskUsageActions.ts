export interface DiskUsageThreshold {
  id: string;
  kb: number;
  filterCommand: string;
  containersDescription: string;
}

export const thresholds: DiskUsageThreshold[] = [
  {
    id: "5 GB",
    kb: 5 * 1e6, // ~ 5 GB
    filterCommand: `--filter "name=DAppNodePackage"`,
    containersDescription: "all non-core DAppNode packages"
  },
  {
    id: "1 GB",
    kb: 1 * 1e6, // ~ 1 GB
    filterCommand: `--filter "name=DAppNodePackage" --filter "name=DAppNodeCore-ipfs.dnp.dappnode.eth"`,
    containersDescription: "all non-core DAppNode packages and the IPFS package"
  }
];

/**
 * Free space to start the stopped containers again. Well above the level that
 * stops them, otherwise a syncing client would fill the disk again within hours
 */
export const startAgainThreshold = {
  id: "10 GB",
  kb: 10 * 1e6 // ~ 10 GB
};

/**
 * Decides what to do for the current free space
 *
 * @param activeThresholds ids of the thresholds that have already stopped their containers
 * @param stoppedContainers containers stopped by this daemon that have not been started again
 * @returns
 * - stop: thresholds that must stop their containers now
 * - rearm: thresholds that must stop their containers again if the space runs out again
 * - startAgain: whether to start the stopped containers
 */
export function getDiskUsageActions({
  availableKb,
  activeThresholds,
  stoppedContainers
}: {
  availableKb: number;
  activeThresholds: string[];
  stoppedContainers: Record<string, number>;
}): { stop: DiskUsageThreshold[]; rearm: DiskUsageThreshold[]; startAgain: boolean } {
  const isActive = ({ id }: DiskUsageThreshold): boolean => activeThresholds.includes(id);
  return {
    stop: thresholds.filter((threshold) => availableKb < threshold.kb && !isActive(threshold)),
    rearm: thresholds.filter((threshold) => availableKb > 1.2 * threshold.kb && isActive(threshold)),
    startAgain: availableKb >= startAgainThreshold.kb && Object.keys(stoppedContainers).length > 0
  };
}

export interface ContainerStatus {
  containerName: string;
  dnpName: string;
  serviceName: string;
  /** Docker restart policy: "always", "unless-stopped"... */
  restartPolicy: string;
  /** Docker state: "running", "exited", "created"... */
  state: string;
  /** Unix ms of the last start. Before 1970 if it was never started */
  startedAt: number;
}

/**
 * Returns the names of the stopped containers that must not be started again,
 * because someone has handled them since: the user, a full backup restore, ...
 * - If a container was started after the stop, nothing of its package is
 *   started, also if it is stopped now
 * - If a container runs without having been started, the stop did not work
 * - With the policy `always` docker starts it too, when the host restarts. That
 *   says nothing about the rest of its package
 *
 * A container recreated by an update has another id and has never been started:
 * it's still to be started. One that does not exist may be about to be recreated.
 */
export function getContainersToForget({
  stoppedContainers,
  containers,
  heldStoppedDnps
}: {
  stoppedContainers: Record<string, number>;
  containers: ContainerStatus[];
  heldStoppedDnps: string[];
}): string[] {
  const existing = containers.filter(({ containerName }) => containerName in stoppedContainers);
  const isActive = ({ state }: ContainerStatus): boolean => ["running", "restarting", "paused"].includes(state);
  const handledDnps = new Set([
    ...heldStoppedDnps,
    ...existing
      .filter((c) => c.startedAt > stoppedContainers[c.containerName])
      .filter((c) => !(c.restartPolicy === "always" && isActive(c)))
      .map((c) => c.dnpName)
  ]);
  return existing.filter((c) => handledDnps.has(c.dnpName) || isActive(c)).map((c) => c.containerName);
}
