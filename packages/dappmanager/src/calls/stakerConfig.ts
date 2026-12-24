import { StakerConfigGet, StakerConfigSet, Network } from "@dappnode/types";
import { setStakerConfig } from "@dappnode/stakers";
import { execution, consensus, mevBoost, signer } from "../index.js";

/**
 * Sets the staker configuration: execution and consensus clients, remote signer,
 * mev boost, graffiti, fee recipient address and checkpoint sync url
 */
export async function stakerConfigSet({ stakerConfig }: { stakerConfig: StakerConfigSet }): Promise<void> {
  await setStakerConfig({ execution, consensus, mevBoost, signer }, stakerConfig);
}

/**
 * Returns the current staker configuration: execution and consensus clients,
 * remote signer, mev boost, graffiti, fee recipient address and checkpoint sync url
 */
export async function stakerConfigGet({ network }: { network: Network }): Promise<StakerConfigGet> {
  return await Promise.all([
    await execution.getAllExecutions(network),
    await consensus.getAllConsensus(network),
    await mevBoost.getAllMevBoost(network),
    await signer.getAllSigners(network)
  ]).then(([executionClients, consensusClients, mevBoost, web3signer]) => {
    return {
      executionClients,
      consensusClients,
      mevBoost: mevBoost[0],
      web3Signer: web3signer[0]
    };
  });
}
