import {
  MevBoostHoodi,
  MevBoostMainnet,
  Network,
  StakerItem,
  UserSettings
} from "@dappnode/types";
import { StakerComponent } from "./stakerComponent.js";
import { DappnodeInstaller } from "@dappnode/installer";
import * as db from "@dappnode/db";
import { listPackageNoThrow } from "@dappnode/dockerapi";
import { params } from "@dappnode/params";
import { ComposeFileEditor } from "@dappnode/dockercompose";

export class MevBoost extends StakerComponent {
  readonly DbHandlers: Record<Network, { get: () => boolean; set: (globEnvValue: boolean) => Promise<void> }> = {
    [Network.Mainnet]: db.mevBoostMainnet,
    [Network.Gnosis]: db.mevBoostGnosis,
    [Network.Sepolia]: db.mevBoostSepolia,
    [Network.Hoodi]: db.mevBoostHoodi,
    [Network.Lukso]: db.mevBoostLukso,
    [Network.StarknetMainnet]: db.mevBoostStarknetMainnet,
    [Network.StarknetSepolia]: db.mevBoostStarknetSepolia
  };

  protected static readonly CompatibleMevBoost: Record<Network, { dnpName: string; minVersion: string } | null> = {
    [Network.Mainnet]: {
      dnpName: MevBoostMainnet.Mevboost,
      minVersion: "0.1.0"
    },
    [Network.Gnosis]: null,
    [Network.Hoodi]: {
      dnpName: MevBoostHoodi.Mevboost,
      minVersion: "0.1.0"
    },
    [Network.Lukso]: null,
    [Network.Sepolia]: null,
    [Network.StarknetMainnet]: null,
    [Network.StarknetSepolia]: null
  };

  constructor(dappnodeInstaller: DappnodeInstaller) {
    super(dappnodeInstaller);
  }

  /** Undefined if there is none for the network */
  getMevBoostDnpName(network: Network): string | undefined {
    return MevBoost.CompatibleMevBoost[network]?.dnpName;
  }

  async getAllMevBoost(network: Network): Promise<StakerItem[]> {
    const mevBoostDnpName = MevBoost.CompatibleMevBoost[network]?.dnpName;
    return await super.getAll({
      dnpNames: mevBoostDnpName ? [mevBoostDnpName] : [],
      currentClient: this.DbHandlers[network].get(),
      relays: await this.getMevBoostCurrentRelays(mevBoostDnpName)
    });
  }

  async getMevBoostCurrentRelays(mevBoostDnpName?: string): Promise<string[]> {
    const relays: string[] = [];
    if (!mevBoostDnpName || !(await listPackageNoThrow({ dnpName: mevBoostDnpName }))) return relays;
    const pkgEnv = new ComposeFileEditor(mevBoostDnpName, false).getUserSettings().environment;
    if (pkgEnv) {
      pkgEnv["mev-boost"]["RELAYS"].split(",").forEach((relay) => relays.push(relay));
    }
    return relays;
  }

  /** Connects mev-boost to the staker network if it is running. It is selected only while it runs */
  async repairMevBoostNetworks(network: Network): Promise<void> {
    const mevBoostDnpName = MevBoost.CompatibleMevBoost[network]?.dnpName;

    if (mevBoostDnpName) {
      const isSelected = this.DbHandlers[network].get();
      const isOutdated = (): boolean => this.isSelectionOutdated(network, isSelected, this.DbHandlers[network].get());
      const mevBoostDnp = await listPackageNoThrow({ dnpName: mevBoostDnpName });
      const isRunning = mevBoostDnp?.containers.some((container) => container.running);

      if (!isRunning) {
        if (!isOutdated()) await this.DbHandlers[network].set(false);
        return;
      }

      await this.repairStakerPkgNetworks({
        dnpName: mevBoostDnpName,
        networks: await this.getNetworkSettings(network),
        isOutdated
      });

      if (!isOutdated()) await this.DbHandlers[network].set(true);
    }
  }

  async setNewMevBoost(network: Network, newMevBoostDnpName: string | null, newRelays: string[]) {
    const compatibleMevBoost = MevBoost.CompatibleMevBoost[network];
    await super.setNew({
      newStakerDnpName: newMevBoostDnpName,
      network,
      fullnodeAliases: [`mev-boost.${network}.dncore.dappnode`],
      compatibleClients: compatibleMevBoost ? [compatibleMevBoost] : null,
      userSettings: newMevBoostDnpName ? await this.getUserSettings(network, newRelays) : {},
      prevClient: compatibleMevBoost ? compatibleMevBoost.dnpName : null
    });
    // persist on db
    if (Boolean(newMevBoostDnpName) !== this.DbHandlers[network].get())
      await this.DbHandlers[network].set(newMevBoostDnpName ? true : false);
  }

  private async getUserSettings(network: Network, newRelays: string[] | null): Promise<UserSettings> {
    const mevBoostServiceName = "mev-boost";

    const userSettings: UserSettings = {
      // If the package is not installed, we use the default environment
      environment: newRelays
        ? {
          [mevBoostServiceName]: {
            ["RELAYS"]:
              newRelays
                .join(",")
                .trim()
                .replace(/(^,)|(,$)/g, "") || ""
          }
        }
        : {},
      networks: await this.getNetworkSettings(network)
    };

    return userSettings;
  }

  protected async getNetworkSettings(network: Network): Promise<UserSettings["networks"]> {
    const mevBoostServiceName = "mev-boost";

    return {
      rootNetworks: this.getComposeRootNetworks(network),
      serviceNetworks: {
        [mevBoostServiceName]: {
          [params.DOCKER_STAKER_NETWORKS[network]]: {
            aliases: [`${mevBoostServiceName}.${network}.staker.dappnode`]
          },
          [params.DOCKER_PRIVATE_NETWORK_NAME]: {
            aliases: [`${mevBoostServiceName}.${network}.dncore.dappnode`]
          },
          [params.DOCKER_PRIVATE_NETWORK_NEW_NAME]: {
            aliases: [`${mevBoostServiceName}.${network}.dappnode.private`]
          }
        }
      }
    };
  }
}
