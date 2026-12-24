import { ComposeBusyError, docker } from "@dappnode/dockerapi";
import { params } from "@dappnode/params";
import { logs } from "@dappnode/logger";
import { Execution, Consensus, Signer, MevBoost, isStakerConfigChanging } from "@dappnode/stakers";
import { Network } from "@dappnode/types";

/**
 * Creates the staker network and connects the staker packages to it, except those of a network whose
 * staker configuration is being changed: the change does it for the new clients, and the previous
 * ones are still selected until it ends
 */
export async function createStakerNetworkAndConnectStakerPkgs(
  execution: Execution,
  consensus: Consensus,
  signer: Signer,
  mevBoost: MevBoost
): Promise<void> {
  for (const network of Object.values(Network)) {
    await createDockerStakerNetwork(params.DOCKER_STAKER_NETWORKS[network]);
    if (isStakerConfigChanging(network)) {
      logs.info(`Skipping staker packages of ${network}: its staker configuration is being changed`);
      continue;
    }

    const results = await Promise.allSettled([
      execution.persistSelectedExecutionIfInstalled(network),
      consensus.persistSelectedConsensusIfInstalled(network),
      signer.persistSignerIfInstalledAndRunning(network),
      mevBoost.persistMevBoostIfInstalledAndRunning(network)
    ]);

    const reasons = results.filter((result) => result.status === "rejected").map((result) => result.reason);
    // A package in the middle of another operation is left for the next run
    for (const reason of reasons)
      if (reason instanceof ComposeBusyError) logs.info(`Skipping staker package of ${network}: ${reason.message}`);
    const errors = reasons.filter((reason) => !(reason instanceof ComposeBusyError));
    if (errors.length > 0) logs.error(`Errors while connecting staker packages to the network ${network}`, errors);
  }
}

/**
 * Creates the docker staker network
 */
async function createDockerStakerNetwork(network: string): Promise<void> {
  try {
    const stakerNetwork = docker.getNetwork(network);
    await stakerNetwork.inspect();
    logs.info(`docker network ${network} exists`);
  } catch (e) {
    if (e.statusCode === 404) {
      logs.info(`docker network ${network} not found, creating it`);
      await docker.createNetwork({
        Name: network,
        Driver: "bridge",
        IPAM: {
          Driver: "default"
        }
      });
    } else {
      logs.error(`Failed to create docker network ${network}`);
      throw e;
    }
  }
}
