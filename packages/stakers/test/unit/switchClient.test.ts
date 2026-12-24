import "mocha";
import { expect } from "chai";
import * as db from "@dappnode/db";
import { params } from "@dappnode/params";
import { ConsensusClientHoodi, ExecutionClientHoodi, Network, SignerHoodi } from "@dappnode/types";
import { Consensus, Execution, Signer, flagStakerConfigChange } from "../../src/index.js";
import { FakeNode, setInterrupted } from "../testUtils.js";

describe("stakers > client switch", () => {
  const network = Network.Hoodi;
  const stakerNetwork = params.DOCKER_STAKER_NETWORKS[network];
  const teku = ConsensusClientHoodi.Teku;
  const lighthouse = ConsensusClientHoodi.Lighthouse;
  const web3signer = SignerHoodi.Web3signer;
  const nimbus = ConsensusClientHoodi.Nimbus;
  let node: FakeNode;
  let consensus: Consensus;

  /** Runs a switch that must fail, and returns its error message */
  async function failedSwitch(switchClient: Promise<void>): Promise<string> {
    try {
      await switchClient;
    } catch (e) {
      return e.message;
    }
    throw Error("The switch did not fail");
  }

  beforeEach(async () => {
    node = new FakeNode();
    consensus = new Consensus(node.dappnodeInstaller);
    await consensus.DbHandlers[network].set(teku);
  });

  afterEach(() => node.restore());

  it("Replaces the client", async () => {
    node.addPackage(teku, { "beacon-chain": "running", validator: "running" });
    node.addPackage(lighthouse, { "beacon-chain": "exited", validator: "exited" });
    await consensus.setNewConsensus(network, lighthouse);

    expect(node.states(teku)).to.deep.equal({ "beacon-chain": "created", validator: "created" });
    expect(node.composeAliases(teku, "validator")).to.not.have.property(stakerNetwork);
    expect(node.states(lighthouse)).to.deep.equal({ "beacon-chain": "running", validator: "running" });
    expect(consensus.DbHandlers[network].get()).to.equal(lighthouse);
    expect(db.pendingStarts.get(teku)).to.equal(undefined);
  });

  it("Goes back to the previous client if the new one can't be installed", async () => {
    node.addPackage(teku, { "beacon-chain": "running", validator: "running" });

    expect(await failedSwitch(consensus.setNewConsensus(network, lighthouse))).to.equal("download failed");
    expect(node.states(teku)).to.deep.equal({ "beacon-chain": "running", validator: "running" });
    expect(node.composeAliases(teku, "validator")).to.deep.include({
      [stakerNetwork]: ["validator.hoodi.staker.dappnode"],
      [params.DOCKER_PRIVATE_NETWORK_NAME]: [`validator.${teku}`, "validator.hoodi.dncore.dappnode"]
    });
    expect(consensus.DbHandlers[network].get()).to.equal(teku);
    expect(db.pendingStarts.get(teku)).to.equal(undefined);
  });

  it("Goes back to the previous execution client too", async () => {
    const { Geth, Besu } = ExecutionClientHoodi;
    const execution = new Execution(node.dappnodeInstaller);
    await execution.DbHandlers[network].set(Geth);
    node.addPackage(Geth, { geth: "running" });

    expect(await failedSwitch(execution.setNewExecution(network, Besu))).to.equal("download failed");
    expect(node.states(Geth)).to.deep.equal({ geth: "running" });
    expect(node.composeAliases(Geth, "geth")[stakerNetwork]).to.deep.equal(["execution.hoodi.staker.dappnode"]);
  });

  it("Has nothing left to start of an execution client that was replaced", async () => {
    const { Geth, Besu } = ExecutionClientHoodi;
    const execution = new Execution(node.dappnodeInstaller);
    await execution.DbHandlers[network].set(Geth);
    node.addPackage(Geth, { geth: "running" });
    node.addPackage(Besu, { besu: "exited" });

    await execution.setNewExecution(network, Besu);
    expect(db.pendingStarts.get(Geth)).to.equal(undefined);
  });

  it("Does not start the previous client while the new one keeps restarting", async () => {
    node.addPackage(teku, { "beacon-chain": "created", validator: "created" });
    node.addPackage(lighthouse, { "beacon-chain": "restarting", validator: "created" });
    node.failToRecreate(lighthouse);
    setInterrupted({ [teku]: { services: ["validator"], reason: "switch", newClient: lighthouse } });

    expect(await failedSwitch(consensus.undoInterruptedSwitch(network))).to.include("can't be stopped");
    expect(node.states(teku)).to.deep.equal({ "beacon-chain": "created", validator: "created" });
  });

  it("Starts only the services that were running", async () => {
    node.addPackage(teku, { "beacon-chain": "running", validator: "exited" });

    await failedSwitch(consensus.setNewConsensus(network, lighthouse));
    expect(node.states(teku)).to.deep.equal({ "beacon-chain": "running", validator: "created" });
  });

  it("Does not start a previous client that was stopped", async () => {
    node.addPackage(teku, { "beacon-chain": "exited", validator: "exited" });

    await failedSwitch(consensus.setNewConsensus(network, lighthouse));
    expect(node.states(teku)).to.deep.equal({ "beacon-chain": "created", validator: "created" });
    expect(node.composeAliases(teku, "validator")).to.have.property(stakerNetwork);
  });

  it("Stops a new client that was started in part", async () => {
    node.addPackage(teku, { "beacon-chain": "running", validator: "running" });
    node.addPackage(lighthouse, { "beacon-chain": "exited", validator: "exited" });
    node.failToStart(lighthouse);

    expect(await failedSwitch(consensus.setNewConsensus(network, lighthouse))).to.include("port is already allocated");
    expect(node.states(lighthouse)).to.deep.equal({ "beacon-chain": "created", validator: "created" });
    expect(node.composeAliases(lighthouse, "beacon-chain")).to.not.have.property(stakerNetwork);
    expect(node.states(teku)).to.deep.equal({ "beacon-chain": "running", validator: "running" });
  });

  it("Does not start the previous client if the new one can't be stopped", async () => {
    node.addPackage(teku, { "beacon-chain": "running", validator: "running" });
    node.addPackage(lighthouse, { "beacon-chain": "exited", validator: "exited" });
    node.failToStart(lighthouse);
    node.failToRecreate(lighthouse);

    await failedSwitch(consensus.setNewConsensus(network, lighthouse));
    expect(node.states(lighthouse)["beacon-chain"]).to.equal("running");
    expect(node.states(teku)).to.deep.equal({ "beacon-chain": "created", validator: "created" });

    // The next time it can be stopped
    node.failToRecreate("");
    await consensus.undoInterruptedSwitch(network);
    expect(node.states(lighthouse)).to.deep.equal({ "beacon-chain": "created", validator: "created" });
    expect(node.states(teku)).to.deep.equal({ "beacon-chain": "running", validator: "running" });
  });

  it("Does not start later a signer that is deselected", async () => {
    node.addPackage(web3signer, { web3signer: "created" });
    db.pendingStarts.set(web3signer, { services: ["web3signer"], reason: "install" });

    await new Signer(node.dappnodeInstaller).setNewSigner(network, null);
    expect(db.pendingStarts.get(web3signer)).to.equal(undefined);
  });

  it("Goes back to the previous client without starting it if the disk is full since the change began", async () => {
    node.addPackage(teku, { "beacon-chain": "running", validator: "running" });
    // During the download
    const { getReleasesResolved } = node.dappnodeInstaller;
    node.dappnodeInstaller.getReleasesResolved = (...args) => {
      db.forgetServicesOnFullDisk(teku);
      return getReleasesResolved(...args);
    };

    await failedSwitch(consensus.setNewConsensus(network, lighthouse));
    expect(node.states(teku)).to.deep.equal({ "beacon-chain": "created", validator: "created" });
    expect(node.composeAliases(teku, "validator")).to.have.property(stakerNetwork);
    expect(consensus.DbHandlers[network].get()).to.equal(teku);
    expect(db.pendingStarts.get(teku)).to.equal(undefined);
  });

  it("Has nothing left to start once the user applies the same client again", async () => {
    node.addPackage(teku, { "beacon-chain": "created", validator: "created" });
    setInterrupted({ [teku]: { services: ["validator"], reason: "switch", newClient: lighthouse } });

    await consensus.setNewConsensus(network, teku);
    expect(node.states(teku)).to.deep.equal({ "beacon-chain": "running", validator: "running" });
    expect(db.pendingStarts.get(teku)).to.equal(undefined);
  });

  it("Starts the services that a previous change left to start", async () => {
    node.addPackage(teku, { "beacon-chain": "running", validator: "created" });
    setInterrupted({ [teku]: { services: ["validator"], reason: "switch", newClient: lighthouse } });

    await failedSwitch(consensus.setNewConsensus(network, lighthouse));
    expect(node.states(teku)).to.deep.equal({ "beacon-chain": "running", validator: "running" });
  });

  describe("interrupted by a dappmanager restart", () => {
    beforeEach(() => {
      node.addPackage(teku, { "beacon-chain": "created", validator: "created" });
      node.addPackage(lighthouse, { "beacon-chain": "running", validator: "created" });
    });

    it("Goes back to the selected client", async () => {
      setInterrupted({
        [teku]: { services: ["beacon-chain", "validator"], reason: "switch", newClient: lighthouse }
      });
      await consensus.undoInterruptedSwitch(network);

      expect(node.states(teku)).to.deep.equal({ "beacon-chain": "running", validator: "running" });
      expect(node.composeAliases(teku, "validator")).to.have.property(stakerNetwork);
      expect(node.states(lighthouse)).to.deep.equal({ "beacon-chain": "created", validator: "created" });
      expect(db.pendingStarts.getInterrupted()).to.deep.equal({});
    });

    it("Goes back to the selected client without starting it if the disk is full since then", async () => {
      setInterrupted({ [teku]: { services: ["validator"], reason: "switch", newClient: lighthouse } });
      for (const dnpName of [teku, lighthouse]) db.forgetServicesOnFullDisk(dnpName);
      // The user has started the wrong one
      node.setState(lighthouse, "validator", "running");
      await consensus.undoInterruptedSwitch(network);

      expect(node.states(lighthouse)).to.deep.equal({ "beacon-chain": "created", validator: "created" });
      expect(node.composeAliases(lighthouse, "validator")).to.not.have.property(stakerNetwork);
      expect(node.states(teku)).to.deep.equal({ "beacon-chain": "created", validator: "created" });
      expect(node.composeAliases(teku, "validator")).to.have.property(stakerNetwork);
      expect(db.pendingStarts.getInterrupted()).to.deep.equal({});
    });

    it("Does not start the selected client if the user replaces it meanwhile", async () => {
      setInterrupted({
        [teku]: { services: ["beacon-chain", "validator"], reason: "switch", newClient: lighthouse }
      });
      const undone = consensus.undoInterruptedSwitch(network);
      db.pendingStarts.set(teku, { services: ["beacon-chain"], reason: "switch", newClient: nimbus });
      await undone;

      expect(node.states(teku)).to.deep.equal({ "beacon-chain": "created", validator: "created" });
      expect(db.pendingStarts.get(teku)?.newClient).to.equal(nimbus);
    });

    it("Does nothing while the user changes the staker configuration", async () => {
      setInterrupted({
        [teku]: { services: ["beacon-chain", "validator"], reason: "switch", newClient: lighthouse }
      });
      const onChangeEnd = flagStakerConfigChange(network);
      await consensus.undoInterruptedSwitch(network);
      onChangeEnd();

      expect(node.commands()).to.deep.equal([]);
    });

    it("Refuses a change of the user while it goes back to the selected client", async () => {
      setInterrupted({ [teku]: { services: ["validator"], reason: "switch", newClient: lighthouse } });
      const undone = consensus.undoInterruptedSwitch(network);
      expect(() => flagStakerConfigChange(network)).to.throw("already being changed");
      await undone;
      flagStakerConfigChange(network)();
    });

    it("Does nothing if the client was not being replaced", async () => {
      setInterrupted({ [teku]: { services: ["beacon-chain", "validator"], reason: "install" } });
      await consensus.undoInterruptedSwitch(network);

      expect(node.commands()).to.deep.equal([]);
    });

    it("Does nothing if the new client is already the selected one", async () => {
      setInterrupted({
        [teku]: { services: ["beacon-chain", "validator"], reason: "switch", newClient: lighthouse }
      });
      await consensus.DbHandlers[network].set(lighthouse);
      await consensus.undoInterruptedSwitch(network);

      expect(node.commands()).to.deep.equal([]);
    });
  });
});
