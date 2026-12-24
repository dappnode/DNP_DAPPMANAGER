import "mocha";
import { expect } from "chai";
import fs from "fs";
import * as db from "@dappnode/db";
import { ComposeBusyError, docker, withComposeLock } from "@dappnode/dockerapi";
import { ComposeEditor, ComposeFileEditor } from "@dappnode/dockercompose";
import { params } from "@dappnode/params";
import {
  ConsensusClientHoodi,
  ContainerState,
  ExecutionClientHoodi,
  MevBoostHoodi,
  Network,
  SignerHoodi
} from "@dappnode/types";
import { Consensus, Execution, MevBoost, Signer } from "../../src/index.js";
import { FakeNode } from "../testUtils.js";

describe("Staker components > repair of the networks", () => {
  const network = Network.Hoodi;
  const stakerNetwork = params.DOCKER_STAKER_NETWORKS[network];
  const dncoreNetwork = params.DOCKER_PRIVATE_NETWORK_NAME;
  const privateNetwork = params.DOCKER_PRIVATE_NETWORK_NEW_NAME;
  const geth = ExecutionClientHoodi.Geth;
  const nethermind = ExecutionClientHoodi.Nethermind;
  const teku = ConsensusClientHoodi.Teku;
  const web3signer = SignerHoodi.Web3signer;
  const mevBoost = MevBoostHoodi.Mevboost;
  let node: FakeNode;

  beforeEach(() => {
    node = new FakeNode();
  });

  afterEach(() => {
    node.restore();
    db.clearMainDb();
  });

  /** Staker aliases of a service in each network */
  const getStakerAliases = (names: string[]): Record<string, string[]> => ({
    [stakerNetwork]: names.map((name) => `${name}.hoodi.staker.dappnode`),
    [dncoreNetwork]: names.map((name) => `${name}.hoodi.dncore.dappnode`),
    [privateNetwork]: names.map((name) => `${name}.hoodi.dappnode.private`)
  });

  interface Component {
    dnpName: string;
    /** Aliases of the services that are connected to the staker network */
    services: Record<string, string[]>;
    otherServices: string[];
    select: () => Promise<void>;
    repair: () => Promise<void>;
  }

  const components: Record<string, Component> = {
    execution: {
      dnpName: geth,
      services: { geth: ["execution"] },
      otherServices: ["exporter"],
      select: () => db.executionClientHoodi.set(geth),
      repair: () => new Execution(node.dappnodeInstaller).repairSelectedExecutionNetworks(network)
    },
    consensus: {
      dnpName: teku,
      services: { "beacon-chain": ["beacon-chain"], validator: ["validator"] },
      otherServices: [],
      select: () => db.consensusClientHoodi.set(teku),
      repair: () => new Consensus(node.dappnodeInstaller).repairSelectedConsensusNetworks(network)
    },
    signer: {
      dnpName: web3signer,
      services: { web3signer: ["web3signer", "signer"] },
      otherServices: ["flyway", "postgres"],
      select: async () => undefined,
      repair: () => new Signer(node.dappnodeInstaller).repairSignerNetworks(network)
    },
    "mev-boost": {
      dnpName: mevBoost,
      services: { "mev-boost": ["mev-boost"] },
      otherServices: ["exporter"],
      select: () => db.mevBoostHoodi.set(true),
      repair: () => new MevBoost(node.dappnodeInstaller).repairMevBoostNetworks(network)
    }
  };

  for (const [name, { dnpName, services, otherServices, select, repair }] of Object.entries(components))
    describe(name, () => {
      const allServices = [...Object.keys(services), ...otherServices];

      async function addPackage(getState: (serviceName: string, index: number) => ContainerState): Promise<void> {
        node.addPackage(dnpName, Object.fromEntries(allServices.map((service, i) => [service, getState(service, i)])));
        // Connected by the package's own compose file
        for (const service of allServices)
          node.containerNetworks[node.containerName(dnpName, service)] = {
            [dncoreNetwork]: [service, `${service}.${dnpName}`]
          };
        await select();
      }

      function expectNoContainerTouched(states: Record<string, string>): void {
        expect(node.commands()).to.deep.equal([]);
        expect(node.states(dnpName)).to.deep.equal(states);
      }

      function expectConnected(): void {
        for (const [service, names] of Object.entries(services)) {
          const composeAliases = node.composeAliases(dnpName, service);
          const containerAliases = node.containerNetworks[node.containerName(dnpName, service)];
          for (const [networkName, aliases] of Object.entries(getStakerAliases(names))) {
            expect(composeAliases[networkName], `compose ${service} ${networkName}`).to.include.members(aliases);
            expect(containerAliases[networkName], `${service} ${networkName}`).to.have.members([
              service,
              ...(composeAliases[networkName] ?? [])
            ]);
          }
          // Keeps the ones of the package
          expect(containerAliases[dncoreNetwork]).to.include(`${service}.${dnpName}`);
        }
        for (const service of otherServices)
          expect(node.containerNetworks[node.containerName(dnpName, service)]).to.have.all.keys(dncoreNetwork);
      }

      it("Connects the running containers without recreating them", async () => {
        await addPackage(() => "running");
        await repair();

        expectNoContainerTouched(Object.fromEntries(allServices.map((service) => [service, "running"])));
        expectConnected();
      });

      it("Does not touch what is already connected", async () => {
        await addPackage(() => "running");
        await repair();
        const composePath = ComposeEditor.getComposePath(dnpName, false);
        const { ino } = fs.statSync(composePath);
        node.networkCalls.length = 0;
        await repair();

        expect(node.networkCalls).to.deep.equal([]);
        // The file is replaced each time it's written
        expect(fs.statSync(composePath).ino).to.equal(ino);
      });

      it("Does not start the services that are stopped", async () => {
        // The service of the staker is stopped, or the last one if the package has more than one
        const stopped = Object.keys(services).slice(-1)[0];
        const states = Object.fromEntries(
          allServices.map((service) => [service, service === stopped ? "exited" : "running"])
        );
        await addPackage((service) => states[service] as ContainerState);
        await repair();

        expectNoContainerTouched(states);
        expectConnected();
      });

      it("Does not start a package that is stopped", async () => {
        await addPackage((_service, i) => (i === 0 ? "created" : "exited"));
        await repair();

        expectNoContainerTouched(
          Object.fromEntries(allServices.map((service, i) => [service, i === 0 ? "created" : "exited"]))
        );
        // The signer and mev-boost are connected only while they run
        if (name === "execution" || name === "consensus") expectConnected();
        else expect(node.networkCalls).to.deep.equal([]);
      });
    });

  it("Leaves a package with an operation in progress for the next time", async () => {
    node.addPackage(geth, { geth: "exited" });
    await db.executionClientHoodi.set(geth);
    const composePath = ComposeEditor.getComposePath(geth, false);
    const composeBefore = fs.readFileSync(composePath, "utf8");

    const error = await withComposeLock(composePath, async () =>
      components.execution.repair().then(
        () => null,
        (e) => e
      )
    );

    expect(error).to.be.instanceOf(ComposeBusyError);
    expect(node.networkCalls).to.deep.equal([]);
    expect(fs.readFileSync(composePath, "utf8")).to.equal(composeBefore);
  });

  for (const { name, selection, previous, other, repair } of [
    {
      name: "execution",
      selection: db.executionClientHoodi,
      previous: geth,
      other: nethermind,
      repair: components.execution.repair
    },
    {
      name: "consensus",
      selection: db.consensusClientHoodi,
      previous: teku,
      other: ConsensusClientHoodi.Lighthouse,
      repair: components.consensus.repair
    }
  ]) {
    it(`Does not select the previous ${name} client again if the user selects another one meanwhile`, async () => {
      node.addPackage(previous, Object.fromEntries(Object.keys(components[name].services).map((s) => [s, "running"])));
      await selection.set(previous);
      const { getContainer } = docker;
      docker.getContainer = ((containerName: string) => ({
        inspect: async () => {
          docker.getContainer = getContainer;
          await selection.set(other);
          return docker.getContainer(containerName).inspect();
        }
      })) as unknown as typeof docker.getContainer;
      await repair();

      expect(selection.get()).to.equal(other);
    });

    it(`Does not clear the ${name} client of the user while it checks if the previous one is installed`, async () => {
      await selection.set(previous);
      const { listContainers } = docker;
      docker.listContainers = async () => {
        docker.listContainers = listContainers;
        await selection.set(other);
        return [];
      };
      await repair();

      expect(selection.get()).to.equal(other);
    });
  }

  it("Does not connect a container to a network that is no longer in its compose file", async () => {
    node.addPackage(geth, { geth: "running" });
    await db.executionClientHoodi.set(geth);
    const { getContainer } = docker;
    docker.getContainer = ((containerName: string) => ({
      inspect: async () => {
        docker.getContainer = getContainer;
        const composeEditor = new ComposeFileEditor(geth, false);
        composeEditor.services().geth.removeNetwork(stakerNetwork);
        composeEditor.write();
        return docker.getContainer(containerName).inspect();
      }
    })) as unknown as typeof docker.getContainer;
    await components.execution.repair();

    expect(node.networkCalls.filter((call) => call.startsWith(`connect ${stakerNetwork}`))).to.deep.equal([]);
    expect(node.networkCalls.filter((call) => call.startsWith(`connect ${dncoreNetwork}`))).to.have.length(1);
  });

  it("Does not select mev-boost again if the user deselects it meanwhile", async () => {
    node.addPackage(mevBoost, { "mev-boost": "running" });
    await db.mevBoostHoodi.set(true);
    const { getNetwork } = docker;
    docker.getNetwork = ((networkName: string) => ({
      connect: async (options: unknown) => {
        docker.getNetwork = getNetwork;
        await docker.getNetwork(networkName).connect(options);
        await db.mevBoostHoodi.set(false);
      }
    })) as unknown as typeof docker.getNetwork;
    await components["mev-boost"].repair();

    expect(node.networkCalls).to.have.length(1);
    expect(db.mevBoostHoodi.get()).to.equal(false);
  });

  it("Clears the selection of a client that is not installed", async () => {
    await db.consensusClientHoodi.set(teku);
    await components.consensus.repair();

    expect(db.consensusClientHoodi.get()).to.not.equal(teku);
  });

  it("Does not wait for the backup node of the premium package", async () => {
    node.addPackage(teku, { "beacon-chain": "running", validator: "running" });
    await db.consensusClientHoodi.set(teku);
    let isRequested = false;
    globalThis.fetch = async () => {
      isRequested = true;
      throw Error("fetch failed");
    };
    await components.consensus.repair();

    expect(isRequested).to.equal(false);
  });

  describe("when the user applies the staker configuration", () => {
    it("Recreates a running mev-boost with its new relays", async () => {
      node.addPackage(
        mevBoost,
        { "mev-boost": "running" },
        { services: { "mev-boost": { environment: { RELAYS: "https://old.relay" } } } as never }
      );
      await db.mevBoostHoodi.set(true);
      await new MevBoost(node.dappnodeInstaller).setNewMevBoost(network, mevBoost, ["https://new.relay"]);

      expect(await new MevBoost(node.dappnodeInstaller).getMevBoostCurrentRelays(mevBoost)).to.deep.equal([
        "https://new.relay"
      ]);
      expect(node.commands()).to.deep.equal([`${mevBoost} up --detach`]);
    });

    it("Connects a client that was already running when it is selected", async () => {
      node.addPackage(geth, { geth: "running" });
      await new Execution(node.dappnodeInstaller).setNewExecution(network, geth);

      // Docker compose recreates the container if the networks of the compose file changed
      expect(node.composeAliases(geth, "geth")[stakerNetwork]).to.deep.equal(["execution.hoodi.staker.dappnode"]);
      expect(node.commands()).to.deep.equal([`${geth} up --detach`]);
      expect(db.executionClientHoodi.get()).to.equal(geth);
    });

    it("Starts a stopped client that is already the selected one", async () => {
      node.addPackage(teku, { "beacon-chain": "running", validator: "exited" });
      await db.consensusClientHoodi.set(teku);
      await new Consensus(node.dappnodeInstaller).setNewConsensus(network, teku);

      expect(node.states(teku)).to.deep.equal({ "beacon-chain": "running", validator: "running" });
    });
  });

  describe("after a full backup restore", () => {
    it("Leaves a selected client that was restored stopped as it is", async () => {
      node.addPackage(teku, { "beacon-chain": "created", validator: "created" });
      await db.consensusClientHoodi.set(teku);
      db.fullBackupRestoreHeldStopped.set([teku]);
      await components.consensus.repair();
      // The user starts one of its services
      node.setState(teku, "beacon-chain", "running");
      await components.consensus.repair();

      expect(node.commands()).to.deep.equal([]);
      expect(node.states(teku)).to.deep.equal({ "beacon-chain": "running", validator: "created" });
      expect(db.consensusClientHoodi.get()).to.equal(teku);
    });
  });
});
