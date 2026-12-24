import {
  ExecutionClientGnosis,
  ExecutionClientHoodi,
  ExecutionClientSepolia,
  ExecutionClientLukso,
  ExecutionClientMainnet,
  StarknetExecutionMainnet,
  StarknetExecutionSepolia,
  Network,
  StakerItem,
  UserSettings
} from "@dappnode/types";
import { StakerComponent } from "./stakerComponent.js";
import { DappnodeInstaller } from "@dappnode/installer";
import * as db from "@dappnode/db";
import { params } from "@dappnode/params";
import { listPackage } from "@dappnode/dockerapi";
import { logs } from "@dappnode/logger";
import { gt } from "semver";

// TODO: move ethereumClient logic here

export class Execution extends StakerComponent {
  readonly DbHandlers: Record<
    Network,
    {
      get: () => string | null | undefined;
      set: (globEnvValue: string | null | undefined) => Promise<void>;
    }
  > = {
      [Network.Mainnet]: db.executionClientMainnet,
      [Network.Gnosis]: db.executionClientGnosis,
      [Network.Sepolia]: db.executionClientSepolia,
      [Network.Hoodi]: db.executionClientHoodi,
      [Network.Lukso]: db.executionClientLukso,
      [Network.StarknetMainnet]: db.executionStarknetMainnet,
      [Network.StarknetSepolia]: db.executionStarknetSepolia
    };

  protected static readonly CompatibleExecutions: Record<Network, { dnpName: string; minVersion: string }[]> = {
    [Network.Mainnet]: [
      { dnpName: ExecutionClientMainnet.Reth, minVersion: "0.1.0" },
      { dnpName: ExecutionClientMainnet.Geth, minVersion: "0.1.37" },
      { dnpName: ExecutionClientMainnet.Nethermind, minVersion: "1.0.27" },
      { dnpName: ExecutionClientMainnet.Erigon, minVersion: "0.1.34" },
      { dnpName: ExecutionClientMainnet.Besu, minVersion: "1.2.6" }
    ],
    [Network.Gnosis]: [
      { dnpName: ExecutionClientGnosis.Nethermind, minVersion: "1.0.18" },
      { dnpName: ExecutionClientGnosis.Erigon, minVersion: "0.1.0" },
      { dnpName: ExecutionClientGnosis.Geth, minVersion: "0.1.0" },
      { dnpName: ExecutionClientGnosis.Reth, minVersion: "0.1.0" }
    ],
    [Network.Hoodi]: [
      { dnpName: ExecutionClientHoodi.Reth, minVersion: "0.1.0" },
      { dnpName: ExecutionClientHoodi.Geth, minVersion: "0.1.0" },
      { dnpName: ExecutionClientHoodi.Erigon, minVersion: "0.1.0" },
      { dnpName: ExecutionClientHoodi.Nethermind, minVersion: "0.1.0" },
      { dnpName: ExecutionClientHoodi.Besu, minVersion: "0.1.0" }
    ],
    [Network.Sepolia]: [
      { dnpName: ExecutionClientSepolia.Geth, minVersion: "0.1.3" },
      { dnpName: ExecutionClientSepolia.Reth, minVersion: "0.1.0" }
    ],
    [Network.Lukso]: [{ dnpName: ExecutionClientLukso.Geth, minVersion: "0.1.0" }],
    [Network.StarknetMainnet]: [
      { dnpName: StarknetExecutionMainnet.Juno, minVersion: "0.1.0" },
      { dnpName: StarknetExecutionMainnet.Pathfinder, minVersion: "0.1.0" }
    ],
    [Network.StarknetSepolia]: [
      { dnpName: StarknetExecutionSepolia.Juno, minVersion: "0.1.0" },
      { dnpName: StarknetExecutionSepolia.Pathfinder, minVersion: "0.1.0" }
    ]
  };

  constructor(dappnodeInstaller: DappnodeInstaller) {
    super(dappnodeInstaller);
  }

  async getAllExecutions(network: Network): Promise<StakerItem[]> {
    return await super.getAll({
      dnpNames: Execution.CompatibleExecutions[network].map((client) => client.dnpName),
      currentClient: this.DbHandlers[network].get()
    });
  }

  /** Connects the selected client to the staker network, without starting it */
  async repairSelectedExecutionNetworks(network: Network): Promise<void> {
    const currentExecutionDnpName = this.DbHandlers[network].get();
    if (currentExecutionDnpName) {
      const isOutdated = (): boolean =>
        this.isSelectionOutdated(network, currentExecutionDnpName, this.DbHandlers[network].get());
      const isInstalled = await this.isPackageInstalled(currentExecutionDnpName);

      if (!isInstalled) {
        // update status in db
        if (!isOutdated()) await this.DbHandlers[network].set(undefined);
        return;
      }

      const networks = await this.getNetworkSettings(network, currentExecutionDnpName);

      if (await this.isHeldStoppedByRestore(currentExecutionDnpName)) {
        logs.info(`${currentExecutionDnpName} is held stopped by a full backup restore, not connecting it`);
      } else {
        await this.repairStakerPkgNetworks({ dnpName: currentExecutionDnpName, networks, isOutdated });
      }

      // Updates the packages that use the selection
      if (!isOutdated()) await this.DbHandlers[network].set(currentExecutionDnpName);
    }
  }

  /** Whether the change that was selecting it did not end, see `resumePendingStarts` */
  async isUnselectedClient(dnpName: string): Promise<boolean> {
    return await super.isClientUnselected(dnpName, Execution.CompatibleExecutions, (network) =>
      this.DbHandlers[network].get()
    );
  }

  /** Goes back to the selected client if a change of it did not end */
  async undoInterruptedSwitch(network: Network): Promise<void> {
    await super.undoInterruptedClientSwitch({
      network,
      selectedClient: this.DbHandlers[network].get(),
      fullnodeAliases: this.getFullnodeAliases(network)
    });
  }

  async setNewExecution(network: Network, newExecutionDnpName: string | null) {
    const prevExecClientDnpName = this.DbHandlers[network].get();

    await super.setNew({
      newStakerDnpName: newExecutionDnpName,
      network,
      fullnodeAliases: this.getFullnodeAliases(network),
      compatibleClients: Execution.CompatibleExecutions[network],
      userSettings: await this.getUserSettings(network, newExecutionDnpName),
      prevClient: prevExecClientDnpName
    });

    if (newExecutionDnpName !== prevExecClientDnpName) {
      // persist on db
      await this.DbHandlers[network].set(newExecutionDnpName);
      if (prevExecClientDnpName) db.forgetServicesToStart(prevExecClientDnpName);
    }
  }

  private getFullnodeAliases(network: Network): string[] {
    return [`execution.${network}.dncore.dappnode`];
  }

  private async getUserSettings(network: Network, dnpName: string | null): Promise<UserSettings> {
    if (!dnpName) return {};

    return { networks: await this.getNetworkSettings(network, dnpName) };
  }

  protected async getNetworkSettings(network: Network, dnpName: string): Promise<UserSettings["networks"]> {
    const execService = await this.getExecutionServiceName(dnpName);

    return {
      rootNetworks: this.getComposeRootNetworks(network),
      serviceNetworks: {
        [execService]: {
          [params.DOCKER_STAKER_NETWORKS[network]]: {
            aliases: [`execution.${network}.staker.dappnode`]
          },
          [params.DOCKER_PRIVATE_NETWORK_NAME]: {
            aliases: [`execution.${network}.dncore.dappnode`]
          },
          [params.DOCKER_PRIVATE_NETWORK_NEW_NAME]: {
            aliases: [`execution.${network}.dappnode.private`]
          }
        }
      }
    };
  }

  /**
   * Returns the service name of the execution client
   *
   * TODO: find a better way to get the service name of the execution client or force execution clients to have same service name "execution", similar as consensus clients with beacon-chain and validator services
   */
  private async getExecutionServiceName(dnpName: string): Promise<string> {
    // TODO: geth mainnet is the only execution with service name === dnpName. See https://github.com/dappnode/DAppNodePackage-geth/blob/7e8e5aa860a8861986f675170bfa92215760d32e/docker-compose.yml#L3
    if (dnpName === ExecutionClientMainnet.Geth) {
      logs.info(`Execution mainnet ${dnpName} has service name ${dnpName}`);
      const version = await this.getExecutionVersion(dnpName);
      if (gt(version, "0.1.43")) {
        logs.info(`Version ${version} is greater than 0.1.43. Using service name "geth"`);
        return "geth";
      }
      logs.info(`Version ${version} is less than 0.1.44. Using service name ${dnpName}`);
      return ExecutionClientMainnet.Geth;
    }

    if (dnpName.includes("geth")) return "geth";
    if (dnpName.includes("nethermind")) return "nethermind";
    if (dnpName.includes("erigon")) return "erigon";
    if (dnpName.includes("besu")) return "besu";
    if (dnpName.includes("reth")) return "reth";
    if (dnpName.includes("juno")) return "juno";
    if (dnpName.includes("pathfinder")) return "pathfinder";

    return dnpName;
  }

  private async getExecutionVersion(dnpName: string): Promise<string> {
    const isInstalled = await this.isPackageInstalled(dnpName);

    if (isInstalled) {
      const version = (await listPackage({ dnpName })).version;
      logs.info(`Execution ${dnpName} is installed. Using version ${version}`);
      return version;
    } else {
      const version = (await this.dappnodeInstaller.getVersionAndIpfsHash({ dnpNameOrHash: dnpName })).version;
      logs.info(`Execution ${dnpName} is not installed. Using version ${version} from APM`);
      return version;
    }
  }
}
