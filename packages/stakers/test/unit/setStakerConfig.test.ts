import "mocha";
import { expect } from "chai";
import fs from "fs";
import * as db from "@dappnode/db";
import { ComposeFileEditor } from "@dappnode/dockercompose";
import { DappnodeInstaller, flagPackagesAreInstalling, flagPackagesAreNotInstalling } from "@dappnode/installer";
import {
  ConsensusClientHoodi,
  ExecutionClientHoodi,
  MevBoostHoodi,
  Network,
  SignerHoodi,
  StakerConfigSet,
  UserSettings
} from "@dappnode/types";
import { getDockerComposePath } from "@dappnode/utils";
import {
  Consensus,
  Execution,
  MevBoost,
  Signer,
  flagStakerConfigChange,
  isStakerConfigChanging,
  setStakerConfig
} from "../../src/index.js";
import { FakeNode, setInterrupted } from "../testUtils.js";

const network = Network.Hoodi;
const { Teku, Lighthouse, Nimbus, Prysm } = ConsensusClientHoodi;

describe("stakers > setStakerConfig", () => {
  let node: FakeNode;
  let consensus: Consensus;

  /** Selects a consensus client, as the user does. There is no other staker package */
  const select = (consensusDnpName: string | null, stakerConfig: Partial<StakerConfigSet> = {}): Promise<void> => {
    const installer = node.dappnodeInstaller;
    return setStakerConfig(
      {
        consensus: new Consensus(installer),
        execution: new Execution(installer),
        mevBoost: new MevBoost(installer),
        signer: new Signer(installer)
      },
      {
        network,
        executionDnpName: null,
        consensusDnpName,
        mevBoostDnpName: null,
        relays: [],
        web3signerDnpName: null,
        ...stakerConfig
      }
    );
  };
  const getError = async (promise: Promise<void>): Promise<string> =>
    promise.then(
      () => "",
      (e) => e.message
    );
  const isRunning = (dnpName: string): boolean => Object.values(node.states(dnpName)).includes("running");
  /** Names in the compose file by which the other packages find the selected consensus client */
  const getStakerNames = (dnpName: string): string[] =>
    Object.values(node.composeAliases(dnpName, "beacon-chain"))
      .flatMap((aliases) => aliases ?? [])
      .filter((alias) => /hoodi\.(staker|dncore)\./.test(alias));
  const running = { "beacon-chain": "running", validator: "running" } as const;
  const stopped = { "beacon-chain": "exited", validator: "exited" } as const;

  beforeEach(async () => {
    node = new FakeNode();
    consensus = new Consensus(node.dappnodeInstaller);
    await consensus.DbHandlers[network].set(Teku);
    node.addPackage(Teku, running);
    node.addPackage(Lighthouse, stopped);
    node.addPackage(Nimbus, stopped);
  });

  afterEach(() => node.restore());

  describe("while there is another change of the network", () => {
    let endDownload: () => void;
    let first: Promise<string>;

    beforeEach(async () => {
      const download = new Promise<void>((resolve) => (endDownload = resolve));
      Object.assign(node.dappnodeInstaller, {
        getReleasesResolved: async () => {
          await download;
          throw Error("download failed");
        }
      } as unknown as DappnodeInstaller);
      first = getError(select(Prysm));
      while (isRunning(Teku)) await new Promise((resolve) => setTimeout(resolve, 5));
    });

    it("Refuses the same change again, or a different one, without touching anything", async () => {
      const commands = node.commands();
      const record = db.pendingStarts.get(Teku);
      for (const client of [Prysm, Lighthouse, Teku, null])
        expect(await getError(select(client))).to.include("The staker configuration of hoodi is already being changed");
      expect(node.commands()).to.deep.equal(commands);
      expect(db.pendingStarts.get(Teku)).to.deep.equal(record);
      expect(isRunning(Teku)).to.equal(false);

      endDownload();
      expect(await first).to.equal("download failed");
      expect(node.states(Teku)).to.deep.equal(running);
      // Now it's possible again
      await select(Lighthouse);
      expect(isRunning(Teku)).to.equal(false);
      expect(isRunning(Lighthouse)).to.equal(true);
    });

    it("Allows a change of another network", async () => {
      const { Geth } = ExecutionClientHoodi;
      expect(isStakerConfigChanging(Network.Gnosis)).to.equal(false);
      const error = await getError(select(null, { network: Network.Gnosis, executionDnpName: null }));
      expect(error).to.equal("");
      expect(await getError(select(null, { executionDnpName: Geth }))).to.include("already being changed");
      endDownload();
      await first;
    });

    it("Allows it after a day, if the first change never ends", async () => {
      const { now } = Date;
      const hour = 60 * 60 * 1000;
      try {
        Date.now = () => now() + 23 * hour;
        expect(() => flagStakerConfigChange(network)).to.throw("already being changed");
        Date.now = () => now() + 25 * hour;
        const onChangeEnd = flagStakerConfigChange(network);
        // The end of the first one does not end the second one
        endDownload();
        await first;
        expect(isStakerConfigChanging(network)).to.equal(true);
        onChangeEnd();
        expect(isStakerConfigChanging(network)).to.equal(false);
      } finally {
        Date.now = now;
      }
    });
  });

  it("Refuses a change while one of its clients is being updated, without touching anything", async () => {
    for (const [updated, client] of [
      [Teku, Lighthouse],
      [Lighthouse, Lighthouse],
      [Teku, null],
      // They are not selected, so the change would stop them
      [SignerHoodi.Web3signer, Lighthouse],
      [MevBoostHoodi.Mevboost, Lighthouse]
    ]) {
      flagPackagesAreInstalling([updated as string]);
      const error = await getError(select(client));
      flagPackagesAreNotInstalling([updated as string]);
      expect(error).to.include("is being installed or updated").and.include("restart the dappmanager");
    }
    expect(node.commands()).to.deep.equal([]);
    expect(db.pendingStarts.get(Teku)).to.equal(undefined);
    expect(isStakerConfigChanging(network)).to.equal(false);
  });

  it("Does not select another client while one can't be stopped", async () => {
    node.setState(Teku, "beacon-chain", "exited");
    node.setState(Teku, "validator", "exited");
    node.setState(Lighthouse, "beacon-chain", "restarting");
    setInterrupted({ [Teku]: { services: ["validator"], reason: "switch", newClient: Lighthouse } });
    node.failToRecreate(Lighthouse);

    for (const client of [Teku, Nimbus, null])
      expect(await getError(select(client))).to.include(`${Lighthouse} can't be stopped`);
    expect([Teku, Nimbus].filter(isRunning)).to.deep.equal([]);
    expect(consensus.DbHandlers[network].get()).to.equal(Teku);
    expect(db.pendingStarts.get(Teku)?.newClient).to.equal(Lighthouse);
  });

  it("Does not select another client while one that is not selected can't be stopped", async () => {
    await select(Lighthouse);
    await consensus.DbHandlers[network].set(undefined);
    node.failToRecreate(Lighthouse);

    // After the first time only its container has the names, and no longer its compose file
    for (let i = 0; i < 3; i++) {
      expect(await getError(select(Nimbus))).to.include(`${Lighthouse} can't be stopped`);
      expect(getStakerNames(Lighthouse)).to.deep.equal([]);
      expect(isRunning(Nimbus)).to.equal(false);
    }
  });

  describe("a client whose install fails", () => {
    /** The rollback of the installer removes the containers, but not the compose file */
    function failToInstall(dnpName: string): void {
      Object.assign(node.dappnodeInstaller, {
        getReleasesResolved: async () => {
          node.addPackage(dnpName, stopped);
          const composeEditor = new ComposeFileEditor(dnpName, false);
          composeEditor.applyUserSettings({ networks: await getNetworks(dnpName) }, { dnpName });
          composeEditor.write();
          expect(getStakerNames(dnpName)).to.have.length(2);
          node.removeContainers(dnpName);
          throw Error("port is already allocated");
        }
      });
    }
    /** Networks of a selected client */
    const getNetworks = async (dnpName: string): Promise<UserSettings["networks"]> =>
      await consensus["getNetworkSettings"](network, dnpName);

    it("Does not keep the names in its compose file, for an install from its page", async () => {
      failToInstall(Prysm);
      expect(await getError(select(Prysm))).to.equal("port is already allocated");
      expect(getStakerNames(Prysm)).to.deep.equal([]);
      expect(node.states(Teku)).to.deep.equal(running);
    });

    it("Loses the names with the next change, if there was no selected client", async () => {
      await consensus.DbHandlers[network].set(undefined);
      failToInstall(Prysm);
      expect(await getError(select(Prysm))).to.equal("port is already allocated");
      await select(Nimbus);
      expect(getStakerNames(Prysm)).to.deep.equal([]);
      expect(getStakerNames(Nimbus)).to.have.length(2);
    });

    it("Does not prevent a change if its compose file is not valid", async () => {
      failToInstall(Prysm);
      await getError(select(Prysm));
      fs.writeFileSync(getDockerComposePath(Prysm, false), "services: invalid: yaml");
      await select(Lighthouse);
      expect(isRunning(Lighthouse)).to.equal(true);
    });
  });
});
