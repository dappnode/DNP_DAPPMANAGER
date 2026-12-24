import React from "react";
import SubTitle from "components/SubTitle";
import { useNetworkStats } from "hooks/useNetworkStats";
import { usePackageNodes } from "hooks/usePackageNodes";
import { NoNodesCard, PackageNodesCard, RewardsCard, StatusCard, ValidatorsCard } from "./NetworkCards";
import { DashboardSupportedNetwork, Network, PackageNodeStatus } from "@dappnode/types";
import Loading from "components/Loading";
import "./networkStats.scss";

/** Nodes of other chains, one card per network. A node that declares no network gets a card of its own */
function groupByNetwork(nodes: PackageNodeStatus[]): [string, PackageNodeStatus[]][] {
  const groups = new Map<string, PackageNodeStatus[]>();
  for (const node of nodes) {
    const network = node.network ?? node.dnpName.split(".")[0];
    groups.set(network, [...(groups.get(network) ?? []), node]);
  }
  return [...groups.entries()];
}

const OtherNodes = ({ nodes }: { nodes: PackageNodeStatus[] }) => (
  <div>
    <div className="network-header">
      <SubTitle>OTHER NODES</SubTitle>
    </div>
    <div className="network-cards-container other-nodes">
      {groupByNetwork(nodes).map(([network, networkNodes]) => (
        <PackageNodesCard key={network} network={network} nodes={networkNodes} />
      ))}
    </div>
  </div>
);

export default function NetworkStats() {
  const packageNodes = usePackageNodes();
  const {
    networkStats,
    clientsLoading,
    getNetworkLogo,
    networksWithClients,
    isNetworkNodeLoading,
    isNetworkValidatorsLoading
  } = useNetworkStats();

  // Show global spinner only during the initial discovery phase
  // (fetching client lists + installed packages)
  if (clientsLoading) {
    return (
      <div className="network-stats">
        <Loading />
      </div>
    );
  }

  // After discovery: if no networks have clients, show the nodes of other chains, or the empty state
  if (!networksWithClients || networksWithClients.length === 0) {
    return (
      <div className="network-stats">
        {packageNodes.length > 0 ? <OtherNodes nodes={packageNodes} /> : <NoNodesCard />}
      </div>
    );
  }

  return (
    <div className="network-stats">
      {networksWithClients.map((network) => {
        const data = networkStats[network];
        const NetworkLogo = getNetworkLogo(network as DashboardSupportedNetwork);
        const nodeLoading = isNetworkNodeLoading(network);
        const validatorsLoading = isNetworkValidatorsLoading(network);

        return (
          <div key={network}>
            <div className="network-header">
              <NetworkLogo width={24} height={24} />
              <SubTitle>{(network === Network.Mainnet ? "ethereum" : network).toUpperCase()}</SubTitle>
            </div>

            <div className="network-cards-container">
              <StatusCard
                network={network}
                data={data?.nodeStatus}
                clientsLoading={nodeLoading}
                clientsDnps={data?.clientsDnps}
              />

              {data && data.hasValidators && (
                <ValidatorsCard network={network} validatorsLoading={validatorsLoading} data={data.validators} />
              )}

              {data && data.beaconExplorer && data.validators && data.validators.total > 0 && (
                <RewardsCard network={network} beaconExplorer={data.beaconExplorer} pubKeys={data.validators.pubKeys} />
              )}
            </div>
          </div>
        );
      })}

      {packageNodes.length > 0 && <OtherNodes nodes={packageNodes} />}
    </div>
  );
}
