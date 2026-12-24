import {
  dockerComposeUpPackage,
  dockerContainerInspect,
  dockerNetworkConnect,
  dockerNetworkReconnect,
  listPackageNoThrow,
  listPackages,
  withComposeLock
} from "@dappnode/dockerapi";
import { ComposeFileEditor, parseServiceNetworks } from "@dappnode/dockercompose";
import { DappnodeInstaller, packageGetData, packageInstall, startPendingServices } from "@dappnode/installer";
import { logs } from "@dappnode/logger";
import { InstalledPackageData, PackageContainer, StakerItem, UserSettings, Network } from "@dappnode/types";
import {
  getDockerComposePathSmart,
  getIsInstalled,
  getIsUpdated,
  getIsRunning,
  fileToGatewayUrl
} from "@dappnode/utils";
import fs from "fs";
import { isEqual, uniq } from "lodash-es";
import { lt } from "semver";
import { params } from "@dappnode/params";
import * as db from "@dappnode/db";
import { assertNotBeingInstalled, flagStakerConfigChange, isStakerConfigChanging } from "./configChange.js";

/** Runs now, or comes back by itself: docker starts a `restarting` container again */
function isActive(container: PackageContainer): boolean {
  return container.running || container.state === "restarting";
}

export abstract class StakerComponent {
  protected dappnodeInstaller: DappnodeInstaller;

  constructor(dappnodeInstaller: DappnodeInstaller) {
    this.dappnodeInstaller = dappnodeInstaller;
  }

  /** Networks and aliases of a client while it's the selected one of a network */
  protected abstract getNetworkSettings(network: Network, dnpName: string): Promise<UserSettings["networks"]>;

protected async getAll({
  dnpNames,
  currentClient,
  relays,
  starknetSignerOperationalAddress,
  starknetSignerPrivateKey
}: {
  dnpNames: string[];
  currentClient?: boolean | string | null;
  relays?: string[];
  starknetSignerOperationalAddress?: string;
  starknetSignerPrivateKey?: string;
}): Promise<StakerItem[]> {
    const dnpList = await listPackages();

    return await Promise.all(
      dnpNames.map(async (dnpName) => {
        try {
          await this.dappnodeInstaller.getRepoContract(dnpName);
          const pkgData = await packageGetData(this.dappnodeInstaller, dnpName);
          return {
            status: "ok",
            dnpName,
            avatarUrl: fileToGatewayUrl(pkgData.avatarFile),
            isInstalled: getIsInstalled(pkgData, dnpList),
            isUpdated: getIsUpdated(pkgData, dnpList),
            isRunning: getIsRunning(pkgData, dnpList),
            data: pkgData,
            relays, // only for mevBoost
            starknetSignerOperationalAddress, // only for starknet staking
            starknetSignerPrivateKey, // only for starknet staking
            isSelected: dnpName === currentClient || currentClient === true
          };
        } catch (error) {
          return {
            status: "error",
            dnpName,
            error
          };
        }
      })
    );
  }

  protected async setNew({
    newStakerDnpName,
    network,
    fullnodeAliases,
    compatibleClients,
    userSettings,
    prevClient
  }: {
    newStakerDnpName: string | null | undefined;
    network: Network;
    fullnodeAliases: string[];
    compatibleClients:
      | {
          dnpName: string;
          minVersion: string;
        }[]
      | null;
    userSettings: UserSettings;
    prevClient?: string | null;
  }): Promise<void> {
    // Before anything is changed
    assertNotBeingInstalled([prevClient, newStakerDnpName]);
    await this.stopOtherClients({
      network,
      fullnodeAliases,
      dnpNames: (compatibleClients ?? [])
        .map(({ dnpName }) => dnpName)
        .filter((dnpName) => dnpName !== prevClient && dnpName !== newStakerDnpName),
      replacedClient: prevClient
    });

    if (!prevClient && !newStakerDnpName) {
      logs.info("no client selected, skipping");
      return;
    }

    const currentPkg = await listPackageNoThrow({
      dnpName: prevClient || ""
    });

    if (currentPkg && prevClient && compatibleClients)
      this.ensureCompatibilityRequirements(prevClient, compatibleClients, currentPkg.version);

    if (currentPkg && prevClient && newStakerDnpName && prevClient !== newStakerDnpName) {
      await this.switchClient({
        prevPkg: currentPkg,
        newClient: newStakerDnpName,
        network,
        fullnodeAliases,
        userSettings
      });
    } else {
      if (currentPkg && !newStakerDnpName) {
        await this.unsetStakerPkgConfig({ pkg: currentPkg, network, fullnodeAliases });
        db.forgetServicesToStart(currentPkg.dnpName);
      }
      if (newStakerDnpName)
        await this.setNewStakerPkgConfig(newStakerDnpName, userSettings, {
          isSelected: newStakerDnpName === prevClient
        });
    }
  }

  /**
   * Stops the clients that a change which did not end may have left running with the names of the
   * selected one. Nothing else keeps track of them: they are not selected
   *
   * @param dnpNames All the clients, except the selected one and the new one
   * @param replacedClient Selected one. The change that did not end was replacing it, if it's recorded
   */
  private async stopOtherClients({
    network,
    fullnodeAliases,
    dnpNames,
    replacedClient
  }: {
    network: Network;
    fullnodeAliases: string[];
    dnpNames: string[];
    replacedClient: string | null | undefined;
  }): Promise<void> {
    const { newClient } = (replacedClient && db.pendingStarts.getInterrupted()[replacedClient]) || {};
    const pkgs = await listPackages();
    for (const dnpName of dnpNames) {
      const pkg = pkgs.find((pkg) => pkg.dnpName === dnpName);
      if (!pkg) this.removeStakerNamesOfNotInstalled({ dnpName, network, fullnodeAliases });
      if (!pkg || (dnpName !== newClient && !(await this.hasStakerNames(network, pkg)))) continue;
      logs.info(`Stopping ${dnpName}: it is not a selected client of ${network}`);
      await this.stopClient({ dnpName, network, fullnodeAliases });
    }
  }

  /**
   * An install that fails leaves its compose file, and the next install of the package keeps the networks
   * of that file. The user may install the client on its own, next to the selected one
   */
  private removeStakerNamesOfNotInstalled({
    dnpName,
    network,
    fullnodeAliases
  }: {
    dnpName: string;
    network: Network;
    fullnodeAliases: string[];
  }): void {
    if (!fs.existsSync(getDockerComposePathSmart(dnpName))) return;
    try {
      this.removeStakerNetworkFromCompose(dnpName, params.DOCKER_STAKER_NETWORKS[network]);
      this.removeFullnodeAliasFromDncoreNetwork(dnpName, fullnodeAliases);
    } catch (e) {
      // It must not prevent changing the clients
      logs.error(`Error removing the names of ${network} from the compose file of ${dnpName}`, e);
    }
  }

  /** Whether a client answers to the names of the selected client of a network, or will once it's started */
  private async hasStakerNames(
    network: Network,
    { dnpName, containers }: Pick<InstalledPackageData, "dnpName" | "containers">
  ): Promise<boolean> {
    const stakerNetwork = params.DOCKER_STAKER_NETWORKS[network];
    const { serviceNetworks = {} } = (await this.getNetworkSettings(network, dnpName)) ?? {};
    const names = Object.values(serviceNetworks).flatMap(
      (networks) => parseServiceNetworks(networks)[stakerNetwork]?.aliases ?? []
    );
    const includesNames = (aliases: string[] | null | undefined): boolean =>
      Boolean(aliases?.some((alias) => names.includes(alias)));

    // A package without a compose file must not prevent changing the clients
    const compose = fs.existsSync(getDockerComposePathSmart(dnpName)) ? new ComposeFileEditor(dnpName, false) : null;
    const services = Object.values(compose?.services() ?? {});
    if (services.some((service) => includesNames(service.getNetworks()[stakerNetwork]?.aliases))) return true;
    // The file no longer has them if it could be edited, but then the container could not be stopped
    for (const { containerName } of containers.filter(isActive)) {
      const { Networks } = (await dockerContainerInspect(containerName)).NetworkSettings;
      if (includesNames(Networks[stakerNetwork]?.Aliases)) return true;
    }
    return false;
  }

  /** Whether it has the names of the selected client of a network, but the change that was selecting it did not end */
  protected async isClientUnselected(
    dnpName: string,
    compatibleClients: Record<Network, { dnpName: string }[]>,
    getSelectedClient: (network: Network) => string | null | undefined
  ): Promise<boolean> {
    const networks = Object.values(Network).filter((network) =>
      compatibleClients[network].some((client) => client.dnpName === dnpName)
    );
    if (networks.length === 0 || networks.some((network) => getSelectedClient(network) === dnpName)) return false;
    // An interrupted install may have only written its compose file
    const containers = (await listPackageNoThrow({ dnpName }))?.containers ?? [];
    for (const network of networks) if (await this.hasStakerNames(network, { dnpName, containers })) return true;
    return false;
  }

  /** Leaves a client stopped, and without the names of the selected one. Throws if it still runs */
  private async stopClient({
    dnpName,
    network,
    fullnodeAliases
  }: {
    dnpName: string;
    network: Network;
    fullnodeAliases: string[];
  }): Promise<void> {
    db.forgetServicesToStart(dnpName);
    const pkg = await listPackageNoThrow({ dnpName });
    if (!pkg) return this.removeStakerNamesOfNotInstalled({ dnpName, network, fullnodeAliases });
    await this.unsetStakerPkgConfig({ pkg, network, fullnodeAliases }).catch((e) =>
      logs.error(`Error stopping ${dnpName}`, e)
    );
    // Never run two clients with the same keys
    if ((await listPackageNoThrow({ dnpName }))?.containers.some(isActive))
      throw Error(`${dnpName} can't be stopped, and only one client of ${network} may run. Stop it from its page`);
  }

  /**
   * Replaces the selected client. If it fails, the previous client goes back to how it was.
   *
   * The caller must store the new client as the selected one, and then forget the services to start
   * of the previous one: until then a dappmanager restart returns to it, see `undoInterruptedSwitch`
   */
  private async switchClient({
    prevPkg,
    newClient,
    network,
    fullnodeAliases,
    userSettings
  }: {
    prevPkg: InstalledPackageData;
    newClient: string;
    network: Network;
    fullnodeAliases: string[];
    userSettings: UserSettings;
  }): Promise<void> {
    const prevClient = prevPkg.dnpName;
    const activeServices = prevPkg.containers.filter(isActive).map((container) => container.serviceName);
    // An operation before this one may have left services to start
    const services = uniq([...activeServices, ...(db.pendingStarts.get(prevClient)?.services ?? [])]);
    db.pendingStarts.set(prevClient, { services, reason: "switch", newClient });

    try {
      await this.unsetStakerPkgConfig({ pkg: prevPkg, network, fullnodeAliases });
      await this.setNewStakerPkgConfig(newClient, userSettings);
    } catch (e) {
      logs.error(`Error switching from ${prevClient} to ${newClient}, going back to ${prevClient}`, e);
      await this.undoSwitch({ prevClient, newClient, network, fullnodeAliases }).catch((undoError) =>
        logs.error(`Error going back to ${prevClient}`, undoError)
      );
      db.pendingStarts.setInterrupted(prevClient);
      throw e;
    }
  }

  private async setNewStakerPkgConfig(
    dnpName: string,
    userSettings: UserSettings,
    { isSelected = false }: { isSelected?: boolean } = {}
  ): Promise<void> {
    await this.applyStakerPkgConfig({
      dnpName,
      isInstalled: Boolean(await listPackageNoThrow({ dnpName })),
      isSelected,
      userSettings
    });
    db.forgetServicesToStart(dnpName);
  }

  /**
   * Leaves the previous client of a switch as it was before: connected to the staker network, and
   * with the services running that were running. The new client is left stopped
   */
  private async undoSwitch({
    prevClient,
    newClient,
    network,
    fullnodeAliases
  }: {
    prevClient: string;
    newClient: string;
    network: Network;
    fullnodeAliases: string[];
  }): Promise<void> {
    const pendingStart = db.pendingStarts.get(prevClient);
    // Some of its services may have been started
    await this.stopClient({ dnpName: newClient, network, fullnodeAliases });

    const networks = await this.getNetworkSettings(network, prevClient);
    // The user has started, stopped or replaced the previous client meanwhile
    if (!isEqual(db.pendingStarts.get(prevClient), pendingStart)) return;

    const composeEditor = new ComposeFileEditor(prevClient, false);
    composeEditor.applyUserSettings({ networks }, { dnpName: prevClient });
    composeEditor.write();

    await startPendingServices(prevClient);
  }

  /**
   * Goes back to the selected client if the dappmanager restarted while it was being replaced, or if
   * it could not go back to it when the change failed
   */
  protected async undoInterruptedClientSwitch({
    network,
    selectedClient,
    fullnodeAliases
  }: {
    network: Network;
    selectedClient: string | null | undefined;
    fullnodeAliases: string[];
  }): Promise<void> {
    const pendingStart = selectedClient && db.pendingStarts.getInterrupted()[selectedClient];
    if (!pendingStart || !pendingStart.newClient || isStakerConfigChanging(network)) return;

    const onChangeEnd = flagStakerConfigChange(network);
    try {
      const { newClient } = pendingStart;
      logs.info(`The switch from ${selectedClient} to ${newClient} did not end, going back to ${selectedClient}`);
      await this.undoSwitch({ prevClient: selectedClient, newClient, network, fullnodeAliases });
    } finally {
      onChangeEnd();
    }
  }

  protected async isPackageInstalled(dnpName: string): Promise<boolean> {
    const dnp = await listPackageNoThrow({ dnpName });

    return Boolean(dnp);
  }

  /**
   * A full backup restore installs packages stopped until their data is
   * written, and leaves validators stopped for the user to start: starting
   * one here would initialise fresh state or run keys that may still be live
   * on the old node. It also leaves a client stopped that was stopped on the
   * backed-up node. Once any of its containers runs, the restore or the
   * user has started it and it is handled as usual
   */
  protected async isHeldStoppedByRestore(dnpName: string): Promise<boolean> {
    if (!db.fullBackupRestoreHeldStopped.get().includes(dnpName)) return false;
    const dnp = await listPackageNoThrow({ dnpName });
    return !dnp?.containers.some((container) => container.running);
  }

  /**
   * Whether the staker configuration is being changed, or has changed since the periodic call read the
   * selected client. Such a call must check it right before it writes anything, with no `await` in
   * between. Otherwise it brings back the client that the change has just replaced
   */
  protected isSelectionOutdated<T>(network: Network, readSelection?: T, currentSelection?: T): boolean {
    const isOutdated = isStakerConfigChanging(network) || readSelection !== currentSelection;
    if (isOutdated) logs.info(`Skipping staker package of ${network}: its staker configuration is being changed`);
    return isOutdated;
  }

  protected getComposeRootNetworks(network: Network): NonNullable<UserSettings["networks"]>["rootNetworks"] {
    return {
      [params.DOCKER_STAKER_NETWORKS[network]]: {
        external: true
      },
      [params.DOCKER_PRIVATE_NETWORK_NAME]: {
        external: true
      }
    };
  }

  /**
   * Repairs the networks of an installed staker pkg, for the periodic calls:
   * - adds the staker networks and aliases to the docker-compose file if they are missing
   * - connects its containers to those networks with their aliases, also the stopped ones
   *
   * It never starts, stops or recreates a container: a pkg stopped by the user stays stopped.
   *
   * Throws `ComposeBusyError` if there is an operation in progress: it may be the one that stops
   * the pkg because the user selects another client
   *
   * @param isOutdated Whether the pkg may no longer be the selected one, see `isSelectionOutdated`
   */
  protected async repairStakerPkgNetworks({
    dnpName,
    networks,
    isOutdated
  }: {
    dnpName: string;
    networks: UserSettings["networks"];
    isOutdated: () => boolean;
  }): Promise<void> {
    const repair = async (): Promise<void> => {
      if (isOutdated()) return;
      const composeEditor = new ComposeFileEditor(dnpName, false);
      composeEditor.applyUserSettings({ networks }, { dnpName });
      if (composeEditor.dump() !== fs.readFileSync(composeEditor.composePath, "utf8")) composeEditor.write();

      const pkg = await listPackageNoThrow({ dnpName });
      for (const { containerName, serviceName } of pkg?.containers || []) {
        const stakerNetworks = parseServiceNetworks(networks?.serviceNetworks?.[serviceName] || {});
        for (const [networkName, { aliases = [] }] of Object.entries(stakerNetworks))
          await this.connectToStakerNetwork({
            dnpName,
            containerName,
            serviceName,
            networkName,
            aliases,
            isOutdated
          }).catch((e) => logs.error(`Error connecting ${containerName} to ${networkName}`, e));
      }
    };

    await withComposeLock(getDockerComposePathSmart(dnpName), repair, { waitIfBusy: false });
  }

  /**
   * Connects a container to a network as docker compose does: with the service name and the aliases
   * of the docker-compose file. Does nothing if it's already connected with the staker aliases
   */
  private async connectToStakerNetwork({
    dnpName,
    containerName,
    serviceName,
    networkName,
    aliases,
    isOutdated
  }: {
    dnpName: string;
    containerName: string;
    serviceName: string;
    networkName: string;
    aliases: string[];
    isOutdated: () => boolean;
  }): Promise<void> {
    // Not from the network: it only lists the containers that are running
    const endpoint = (await dockerContainerInspect(containerName)).NetworkSettings.Networks[networkName];
    if (endpoint && aliases.every((alias) => endpoint.Aliases?.includes(alias))) return;

    if (isOutdated()) return;
    // Read it now: a change of the staker configuration may have removed the network from the file
    const service = new ComposeFileEditor(dnpName, false).services()[serviceName];
    const composeNetwork = service?.getNetworks()[networkName];
    if (!composeNetwork) return;

    logs.info(`Connecting ${containerName} to ${networkName}`);
    // The aliases of a connected container can't be changed
    const connect = endpoint ? dockerNetworkReconnect : dockerNetworkConnect;
    await connect(networkName, containerName, { Aliases: uniq([serviceName, ...(composeNetwork.aliases || [])]) });
  }

  /**
   * Set the staker pkg, when the user selects it:
   * - ensures the staker pkg is installed
   * - connects the staker pkg to the staker network
   * - adds the staker network to the docker-compose file
   * - starts the staker pkg, and recreates it if its settings changed
   */
  private async applyStakerPkgConfig({
    dnpName,
    isInstalled,
    isSelected,
    userSettings
  }: {
    dnpName: string;
    isInstalled: boolean;
    isSelected: boolean;
    userSettings: UserSettings;
  }): Promise<void> {
    if (isInstalled) {
      await this.applyInstalledStakerPkgConfig({ dnpName, isSelected, userSettings });
    } else {
      await packageInstall(this.dappnodeInstaller, {
        name: dnpName,
        userSettings: userSettings ? { [dnpName]: userSettings } : {}
      });
    }
  }

  private async applyInstalledStakerPkgConfig({
    dnpName,
    isSelected,
    userSettings
  }: {
    dnpName: string;
    isSelected: boolean;
    userSettings: UserSettings;
  }): Promise<void> {
    const editCompose = (): void => {
      const composeEditor = new ComposeFileEditor(dnpName, false);

      composeEditor.applyUserSettings(userSettings, { dnpName });
      // it must be called write after applying user settings otherwise the new settings will be lost and therefore the compose up will not have effect
      composeEditor.write();
    };

    // Start all containers. If it fails, the selected client goes on as it was. For a new one see `switchClient`
    if (isSelected) return await db.changeCompose({ dnpName, editCompose, upAll: true });
    editCompose();
    await dockerComposeUpPackage({
      composeArgs: { dnpName },
      upAll: true
      // dockerComposeUpOptions: { noRecreate: true }
    });
  }

  /**
   * Unset staker pkg:
   * - disconnects the staker pkg from the staker network
   * - stops the staker pkg
   * - removes the staker network from the docker-compose file
   */
  private async unsetStakerPkgConfig({
    pkg,
    network,
    fullnodeAliases
  }: {
    pkg: InstalledPackageData;
    network: Network;
    fullnodeAliases: string[];
  }): Promise<void> {
    this.removeStakerNetworkFromCompose(pkg.dnpName, params.DOCKER_STAKER_NETWORKS[network]);
    this.removeFullnodeAliasFromDncoreNetwork(pkg.dnpName, fullnodeAliases);

    // This recreates the package containers so that they include the recently added configuration
    // The flag --no-start is added so that the containers remain stopped after recreation
    await dockerComposeUpPackage({
      composeArgs: { dnpName: pkg.dnpName },
      upAll: false,
      dockerComposeUpOptions: { forceRecreate: true, noStart: true }
    });
  }

  private removeFullnodeAliasFromDncoreNetwork(dnpName: string, fullnodeAliases: string[]): void {
    const composeEditor = new ComposeFileEditor(dnpName, false);
    const services = composeEditor.compose.services;

    for (const [, service] of Object.entries(services)) {
      const serviceNetworks = service.networks;

      if (!serviceNetworks || Array.isArray(serviceNetworks)) continue;

      for (const [networkName, networkSettings] of Object.entries(serviceNetworks)) {
        if (networkName === params.DOCKER_PRIVATE_NETWORK_NAME) {
          const aliases = networkSettings.aliases;
          if (aliases) networkSettings.aliases = aliases.filter((alias) => !fullnodeAliases.includes(alias));
        }
      }
    }

    composeEditor.write();
  }

  private removeStakerNetworkFromCompose(dnpName: string, dockerNetworkName: string): void {
    const composeEditor = new ComposeFileEditor(dnpName, false);
    const services = composeEditor.compose.services;

    // Remove network from root level
    delete composeEditor.compose.networks?.[dockerNetworkName];

    for (const [, service] of Object.entries(services)) {
      const serviceNetworks = service.networks;

      if (!serviceNetworks) continue;

      // Array case
      if (Array.isArray(serviceNetworks))
        service.networks = serviceNetworks.filter((network) => network !== dockerNetworkName);
      // ComposeServiceNetworksObj case
      else delete serviceNetworks[dockerNetworkName];
    }

    composeEditor.write();
  }

  private ensureCompatibilityRequirements(
    dnpName: string,
    compatibleClients: {
      dnpName: string;
      minVersion: string;
    }[],
    pkgVersion: string
  ): void {
    if (!dnpName) return;

    const compatibleClient = compatibleClients.find((c) => c.dnpName === dnpName);

    // ensure valid dnpName
    if (!compatibleClient) throw Error("The selected staker is not compatible with the current network");

    // ensure valid version
    if (compatibleClient?.minVersion && lt(pkgVersion, compatibleClient.minVersion)) {
      throw Error(
        `The selected staker version from ${dnpName} is not compatible with the current network. Required version: ${compatibleClient.minVersion}. Got: ${pkgVersion}`
      );
    }
  }
}
