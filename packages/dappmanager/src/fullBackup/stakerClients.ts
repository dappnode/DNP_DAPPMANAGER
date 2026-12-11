import {
  ConsensusClientGnosis,
  ConsensusClientHoodi,
  ConsensusClientLukso,
  ConsensusClientMainnet,
  ConsensusClientSepolia,
  ExecutionClientGnosis,
  ExecutionClientHoodi,
  ExecutionClientLukso,
  ExecutionClientMainnet,
  ExecutionClientSepolia,
  StarknetConsensusMainnet,
  StarknetConsensusSepolia,
  StarknetExecutionMainnet,
  StarknetExecutionSepolia
} from "@dappnode/types";

interface StakerNetworkClients {
  /** maindb.json keys of the selected execution and consensus client */
  executionKey: string;
  consensusKey: string;
  /** Every execution and consensus client package of the network */
  clients: string[];
}

const network = (
  executionKey: string,
  consensusKey: string,
  execution: Record<string, string>,
  consensus: Record<string, string>
): StakerNetworkClients => ({
  executionKey,
  consensusKey,
  clients: [...Object.values(execution), ...Object.values(consensus)]
});

export const stakerNetworkClients: StakerNetworkClients[] = [
  network("execution-client-mainnet", "consensus-client-mainnet", ExecutionClientMainnet, ConsensusClientMainnet),
  network("execution-client-gnosis", "consensus-client-gnosis", ExecutionClientGnosis, ConsensusClientGnosis),
  network("execution-client-hoodi", "consensus-client-hoodi", ExecutionClientHoodi, ConsensusClientHoodi),
  network("execution-client-sepolia", "consensus-client-sepolia", ExecutionClientSepolia, ConsensusClientSepolia),
  network("execution-client-lukso", "consensus-client-lukso", ExecutionClientLukso, ConsensusClientLukso),
  network("execution-staker-mainnet", "consensus-staker-mainnet", StarknetExecutionMainnet, StarknetConsensusMainnet),
  network("execution-staker-sepolia", "consensus-staker-sepolia", StarknetExecutionSepolia, StarknetConsensusSepolia)
];

/**
 * Whether a package is an execution or consensus client of a network whose
 * staker config selects other clients. Such a client is stopped on a node:
 * the stakers UI stops the previous client when another one is selected.
 * A network with no selection at all has no staker config, so its clients
 * are packages like any other.
 */
export function isUnselectedStakerClient(dnpName: string, selections: Record<string, unknown>): boolean {
  return stakerNetworkClients.some(({ executionKey, consensusKey, clients }) => {
    if (!clients.includes(dnpName)) return false;
    const selected = [selections[executionKey], selections[consensusKey]].filter(
      (value): value is string => typeof value === "string" && value !== ""
    );
    return selected.length > 0 && !selected.includes(dnpName);
  });
}

/**
 * Whether the staker config selects this package as an execution or consensus
 * client: the staker daemon starts such a package, see persistSelectedExecutionIfInstalled
 */
export function isSelectedStakerClient(dnpName: string, selections: Record<string, unknown>): boolean {
  return stakerNetworkClients.some(
    ({ executionKey, consensusKey }) => selections[executionKey] === dnpName || selections[consensusKey] === dnpName
  );
}
