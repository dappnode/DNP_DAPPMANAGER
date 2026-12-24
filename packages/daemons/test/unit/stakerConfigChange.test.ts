import "mocha";
import { expect } from "chai";
import fs from "fs";
import os from "os";
import path from "path";
import { ConsensusClientHoodi, ExecutionClientHoodi, MevBoostHoodi, Network, SignerHoodi } from "@dappnode/types";
import { params } from "@dappnode/params";
import { ComposeEditor } from "@dappnode/dockercompose";
import { docker } from "@dappnode/dockerapi";
import { Consensus, Execution, MevBoost, Signer, flagStakerConfigChange } from "@dappnode/stakers";
import { dappnodeInstaller } from "../testUtils.js";
import { createStakerNetworkAndConnectStakerPkgs } from "../../src/dockerNetworkConfigs/createStakerNetworkAndConnectStakerPkgs.js";
import { disconnectDocker } from "../../../dockerApi/test/disconnectDocker.js";

const network = Network.Hoodi;
const stakerNetworkName = params.DOCKER_STAKER_NETWORKS[network];
const geth = ExecutionClientHoodi.Geth;
const reth = ExecutionClientHoodi.Reth;
const teku = ConsensusClientHoodi.Teku;
const lodestar = ConsensusClientHoodi.Lodestar;
const mevBoostName = MevBoostHoodi.Mevboost;
const signerName = SignerHoodi.Web3signer;

/** Runs the daemon's repair of the staker packages while their configuration is changed */
describe("daemons > dockerNetworkConfigs > staker configuration change", () => {
  const original = {
    path: process.env.PATH,
    repoDir: params.REPO_DIR,
    listContainers: docker.listContainers,
    getContainer: docker.getContainer,
    getNetwork: docker.getNetwork
  };
  let reconnectDocker: () => void;
  let testDir: string;
  let selection: Record<string, unknown>;
  /** Called once, when the containers are listed */
  let onListContainers: () => void | Promise<void>;
  /** Called once, when a container is inspected */
  let onInspect: () => void;
  /** Containers that the daemon has connected to the staker network */
  let connected: string[];
  let execution: Execution;
  let consensus: Consensus;
  let signer: Signer;
  let mevBoost: MevBoost;

  const getStatePath = (dnpName: string): string => path.join(testDir, dnpName, "state");
  const getState = (dnpName: string): string => fs.readFileSync(getStatePath(dnpName), "utf8").trim();
  const setState = (dnpName: string, state: string): void => fs.writeFileSync(getStatePath(dnpName), state);
  const hasStakerNetwork = (dnpName: string): boolean =>
    stakerNetworkName in (ComposeEditor.readFrom(ComposeEditor.getComposePath(dnpName, false)).networks ?? {});
  const getCommands = (): string[] => {
    const commandsPath = path.join(testDir, "commands");
    return fs.existsSync(commandsPath) ? fs.readFileSync(commandsPath, "utf8").trim().split("\n") : [];
  };

  function installPackage(dnpName: string, services: string[], state: string): void {
    fs.mkdirSync(path.join(testDir, dnpName));
    fs.writeFileSync(
      ComposeEditor.getComposePath(dnpName, false),
      `
version: "3.5"
services:
${services.map((name) => `  ${name}:\n    image: ${name}.${dnpName}:10.0.0\n    container_name: DAppNodePackage-${name}.${dnpName}`).join("\n")}
`
    );
    setState(dnpName, state);
  }

  /** Selection kept in memory, to not touch the db of the working directory */
  function mockSelection<T>(
    handlers: Record<Network, { get: () => T; set: (value: T) => Promise<void> }>,
    key: string
  ) {
    for (const name of Object.values(Network))
      handlers[name] = {
        get: () => selection[`${key}-${name}`] as T,
        set: async (value) => {
          selection[`${key}-${name}`] = value;
        }
      };
  }

  /** What the call that sets the staker configuration does */
  async function changeStakerConfig(fn: () => Promise<void>): Promise<void> {
    const onChangeEnd = flagStakerConfigChange(network);
    try {
      await fn();
    } finally {
      onChangeEnd();
    }
  }

  const repair = (): Promise<void> => createStakerNetworkAndConnectStakerPkgs(execution, consensus, signer, mevBoost);

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), "staker-config-change-"));
    params.REPO_DIR = testDir;
    selection = {};
    onListContainers = () => {};
    onInspect = () => {};
    connected = [];

    execution = new Execution(dappnodeInstaller);
    consensus = new Consensus(dappnodeInstaller);
    signer = new Signer(dappnodeInstaller);
    mevBoost = new MevBoost(dappnodeInstaller);
    mockSelection(execution.DbHandlers, "execution");
    mockSelection(consensus.DbHandlers, "consensus");
    mockSelection(mevBoost.DbHandlers, "mev-boost");

    // Fake docker command. Usage: docker compose -f <path> up [options]
    // It logs the command, takes a moment and then sets the state of the containers of the package
    fs.writeFileSync(
      path.join(testDir, "docker"),
      `#!/bin/sh
dir=$(dirname "$3")
echo "$(basename "$dir") $*" | sed "s| compose -f $3||" >> ${testDir}/commands
sleep 0.05
case "$*" in
  *--no-start*) echo created > "$dir/state" ;;
  *) echo running > "$dir/state" ;;
esac
`,
      { mode: 0o755 }
    );
    process.env.PATH = `${testDir}:${original.path}`;
    reconnectDocker = disconnectDocker();

    docker.listContainers = (async () => {
      const callback = onListContainers;
      onListContainers = () => {};
      await callback();
      const dnpNames = fs.readdirSync(testDir).filter((name) => fs.existsSync(getStatePath(name)));
      return dnpNames.flatMap((dnpName) =>
        Object.keys(ComposeEditor.readFrom(ComposeEditor.getComposePath(dnpName, false)).services).map((service) => ({
          Id: `${service}.${dnpName}`,
          Names: [`/DAppNodePackage-${service}.${dnpName}`],
          Image: `${service}.${dnpName}:10.0.0`,
          Labels: { "dappnode.dnp.dnpName": dnpName, "dappnode.dnp.serviceName": service },
          State: getState(dnpName),
          Status: "",
          Ports: [],
          Mounts: [],
          Created: 0
        }))
      );
    }) as unknown as typeof docker.listContainers;
    docker.getContainer = (() => ({
      inspect: async () => {
        const callback = onInspect;
        onInspect = () => {};
        callback();
        return { NetworkSettings: { Networks: {} } };
      }
    })) as unknown as typeof docker.getContainer;
    docker.getNetwork = ((networkName: string) => ({
      inspect: async () => ({}),
      connect: async ({ Container }: { Container: string }) => {
        if (networkName === stakerNetworkName) connected.push(Container);
      }
    })) as unknown as typeof docker.getNetwork;
  });

  afterEach(() => {
    process.env.PATH = original.path;
    params.REPO_DIR = original.repoDir;
    docker.listContainers = original.listContainers;
    docker.getContainer = original.getContainer;
    docker.getNetwork = original.getNetwork;
    reconnectDocker();
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  it("Does not connect the previous client while the new one is being installed", async () => {
    installPackage(geth, ["geth"], "created");
    selection["execution-hoodi"] = geth;

    await changeStakerConfig(repair);

    expect(getCommands()).to.deep.equal([]);
    expect(connected).to.deep.equal([]);
    expect(hasStakerNetwork(geth)).to.equal(false);
  });

  it("Repairs every network except the one that is being changed", async () => {
    const repaired: Network[] = [];
    execution.repairSelectedExecutionNetworks = async (name) => {
      repaired.push(name);
    };

    await changeStakerConfig(repair);

    expect(repaired).to.deep.equal(Object.values(Network).filter((name) => name !== network));
  });

  it("Repairs the network again once the change has ended, also if it failed", async () => {
    installPackage(geth, ["geth"], "created");
    selection["execution-hoodi"] = geth;

    await changeStakerConfig(async () => {
      throw Error("download failed");
    }).catch(() => {});
    await repair();

    expect(hasStakerNetwork(geth)).to.equal(true);
    expect(connected).to.deep.equal([`DAppNodePackage-geth.${geth}`]);
  });

  it("Keeps the selection of a client that is being installed again", async () => {
    selection["execution-hoodi"] = geth;
    selection["consensus-hoodi"] = teku;

    await changeStakerConfig(repair);

    expect(selection["execution-hoodi"]).to.equal(geth);
    expect(selection["consensus-hoodi"]).to.equal(teku);
  });

  it("Leaves the previous client stopped if the change starts when the selection has been read", async () => {
    installPackage(geth, ["geth"], "running");
    installPackage(reth, ["reth"], "created");
    selection["execution-hoodi"] = geth;

    await Promise.all([
      execution.repairSelectedExecutionNetworks(network).catch(() => {}),
      changeStakerConfig(() => execution.setNewExecution(network, reth))
    ]);

    expect(selection["execution-hoodi"]).to.equal(reth);
    expect([getState(geth), getState(reth)]).to.deep.equal(["created", "running"]);
    expect([hasStakerNetwork(geth), hasStakerNetwork(reth)]).to.deep.equal([false, true]);
  });

  it("Leaves the previous client stopped if the whole change happens after the selection has been read", async () => {
    installPackage(teku, ["beacon-chain", "validator"], "running");
    installPackage(lodestar, ["beacon-chain", "validator"], "created");
    selection["consensus-hoodi"] = teku;

    // The containers are listed after the selection is read, and that may take long
    onListContainers = () => changeStakerConfig(() => consensus.setNewConsensus(network, lodestar));
    await consensus.repairSelectedConsensusNetworks(network);

    expect(connected).to.deep.equal([]);
    expect(selection["consensus-hoodi"]).to.equal(lodestar);
    expect([getState(teku), getState(lodestar)]).to.deep.equal(["created", "running"]);
    expect([hasStakerNetwork(teku), hasStakerNetwork(lodestar)]).to.deep.equal([false, true]);
  });

  it("Does not connect the signer if the change starts while its containers are listed", async () => {
    installPackage(signerName, ["web3signer"], "running");
    let onChangeEnd = (): void => {};
    onListContainers = () => (onChangeEnd = flagStakerConfigChange(network));

    await signer.repairSignerNetworks(network).finally(() => onChangeEnd());

    expect(connected).to.deep.equal([]);
    expect(hasStakerNetwork(signerName)).to.equal(false);
  });

  it("Keeps mev-boost selected if the change starts while its containers are listed", async () => {
    installPackage(mevBoostName, ["mev-boost"], "created");
    selection["mev-boost-hoodi"] = true;
    let onChangeEnd = (): void => {};
    onListContainers = () => (onChangeEnd = flagStakerConfigChange(network));

    await mevBoost.repairMevBoostNetworks(network).finally(() => onChangeEnd());

    expect(selection["mev-boost-hoodi"]).to.equal(true);
  });

  it("Does not connect the previous client if the change starts while the daemon is connecting it", async () => {
    installPackage(geth, ["geth"], "running");
    installPackage(reth, ["reth"], "created");
    selection["execution-hoodi"] = geth;

    let changed: Promise<void> | undefined;
    onInspect = () => (changed = changeStakerConfig(() => execution.setNewExecution(network, reth)));
    await execution.repairSelectedExecutionNetworks(network);
    expect(connected).to.deep.equal([]);
    await changed;

    expect(selection["execution-hoodi"]).to.equal(reth);
    expect([getState(geth), getState(reth)]).to.deep.equal(["created", "running"]);
    expect([hasStakerNetwork(geth), hasStakerNetwork(reth)]).to.deep.equal([false, true]);
  });
});
