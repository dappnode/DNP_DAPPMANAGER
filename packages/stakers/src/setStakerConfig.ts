import { StakerConfigSet } from "@dappnode/types";
import { assertNotBeingInstalled, flagStakerConfigChange } from "./configChange.js";
import { Consensus } from "./consensus.js";
import { Execution } from "./execution.js";
import { MevBoost } from "./mevBoost.js";
import { Signer } from "./signer.js";

interface StakerComponents {
  execution: Execution;
  consensus: Consensus;
  mevBoost: MevBoost;
  signer: Signer;
}

/**
 * Sets the staker configuration of a network. Throws without changing anything if it's already being
 * changed, or if one of its clients is being installed or updated
 */
export async function setStakerConfig(components: StakerComponents, stakerConfig: StakerConfigSet): Promise<void> {
  const { execution, consensus, mevBoost, signer } = components;
  const { network } = stakerConfig;
  const onChangeEnd = flagStakerConfigChange(network);
  try {
    assertNotBeingInstalled([
      execution.DbHandlers[network].get(),
      consensus.DbHandlers[network].get(),
      stakerConfig.executionDnpName,
      stakerConfig.consensusDnpName,
      // Also if they are not selected: then they are stopped
      mevBoost.getMevBoostDnpName(network),
      signer.getSignerDnpName(network)
    ]);
    await applyStakerConfig(components, stakerConfig);
  } finally {
    onChangeEnd();
  }
}

async function applyStakerConfig(
  { execution, consensus, mevBoost, signer }: StakerComponents,
  stakerConfig: StakerConfigSet
): Promise<void> {
  const {
    network,
    executionDnpName,
    consensusDnpName,
    mevBoostDnpName,
    relays,
    web3signerDnpName,
    starknetSignerOperationalAddress,
    starknetSignerPrivateKey
  } = stakerConfig;
  await Promise.all([
    await execution.setNewExecution(network, executionDnpName),
    await consensus.setNewConsensus(network, consensusDnpName, {
      starknetSignerOperationalAddress,
      starknetSignerPrivateKey
    }),
    await mevBoost.setNewMevBoost(network, mevBoostDnpName, relays)
  ]);

  // WEB3SIGNER
  // The web3signer deppends on the global envs EXECUTION_CLIENT and CONSENSUS_CLIENT
  // so it is convenient to set it at the end once the db is updated
  await signer.setNewSigner(network, web3signerDnpName);
}
