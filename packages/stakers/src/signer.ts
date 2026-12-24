import {
  Network,
  SignerGnosis,
  SignerHoodi,
  SignerLukso,
  SignerMainnet,
  SignerSepolia,
  StakerItem,
  UserSettings
} from "@dappnode/types";
import { StakerComponent } from "./stakerComponent.js";
import { DappnodeInstaller } from "@dappnode/installer";
import { params } from "@dappnode/params";
import { listPackageNoThrow } from "@dappnode/dockerapi";

export class Signer extends StakerComponent {
  protected static readonly ServiceAliasesMap: Record<string, string[]> = {};

  protected static readonly CompatibleSigners: Record<Network, { dnpName: string; minVersion: string }> = {
    [Network.Mainnet]: {
      dnpName: SignerMainnet.Web3signer,
      minVersion: "0.1.4"
    },
    [Network.Gnosis]: {
      dnpName: SignerGnosis.Web3signer,
      minVersion: "0.1.10"
    },
    [Network.Hoodi]: {
      dnpName: SignerHoodi.Web3signer,
      minVersion: "0.1.0"
    },
    [Network.Lukso]: {
      dnpName: SignerLukso.Web3signer,
      minVersion: "0.1.0"
    },
    [Network.Sepolia]: {
      dnpName: SignerSepolia.Web3signer, 
      minVersion: "0.1.0"
    },
    // TODO: dont exist but need to be added
    [Network.StarknetMainnet]: {
      dnpName: "web3signer-starknet.dnp.dappnode.eth",
      minVersion: "0.1.0"
    },
    [Network.StarknetSepolia]: {
      dnpName: "web3signer-starknet-sepolia.dnp.dappnode.eth",
      minVersion: "0.1.0"
    }
  };

  constructor(dappnodeInstaller: DappnodeInstaller) {
    super(dappnodeInstaller);
  }

  getSignerDnpName(network: Network): string {
    return Signer.CompatibleSigners[network].dnpName;
  }

  async getAllSigners(network: Network): Promise<StakerItem[]> {
    return await super.getAll({
      dnpNames: [Signer.CompatibleSigners[network].dnpName],
      currentClient: Signer.CompatibleSigners[network].dnpName
    });
  }

  /** Connects the signer to the staker network if any of its services is running, without starting the others */
  async repairSignerNetworks(network: Network): Promise<void> {
    const signerDnpName = Signer.CompatibleSigners[network].dnpName;
    const signerDnp = await listPackageNoThrow({ dnpName: signerDnpName });
    const isRunning = signerDnp?.containers.some((container) => container.running);

    if (isRunning)
      await this.repairStakerPkgNetworks({
        dnpName: signerDnpName,
        networks: await this.getNetworkSettings(network),
        isOutdated: () => this.isSelectionOutdated(network)
      });
  }

  async setNewSigner(network: Network, newWeb3signerDnpName: string | null) {
    await super.setNew({
      newStakerDnpName: newWeb3signerDnpName,
      network,
      fullnodeAliases: [`signer.${network}.dncore.dappnode`],
      compatibleClients: [Signer.CompatibleSigners[network]],
      userSettings: await this.getUserSettings(network),
      prevClient: Signer.CompatibleSigners[network].dnpName
    });
  }

  private async getUserSettings(network: Network): Promise<UserSettings> {
    return { networks: await this.getNetworkSettings(network) };
  }

  protected async getNetworkSettings(network: Network): Promise<UserSettings["networks"]> {
    const serviceName = "web3signer";

    return {
      rootNetworks: this.getComposeRootNetworks(network),
      serviceNetworks: {
        [serviceName]: {
          [params.DOCKER_STAKER_NETWORKS[network]]: {
            aliases: [`${serviceName}.${network}.staker.dappnode`, `signer.${network}.staker.dappnode`]
          },
          [params.DOCKER_PRIVATE_NETWORK_NAME]: {
            aliases: [`${serviceName}.${network}.dncore.dappnode`, `signer.${network}.dncore.dappnode`]
          },
          [params.DOCKER_PRIVATE_NETWORK_NEW_NAME]: {
            aliases: [`${serviceName}.${network}.dappnode.private`, `signer.${network}.dappnode.private`]
          }
        }
      }
    };
  }
}
