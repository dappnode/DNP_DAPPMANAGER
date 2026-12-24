import "mocha";
import { expect } from "chai";
import fs from "fs";
import os from "os";
import path from "path";
import * as db from "@dappnode/db";
import { docker } from "@dappnode/dockerapi";
import { afterInstall, flagPackagesAreInstalling } from "@dappnode/installer";
import { notifications } from "@dappnode/notifications";
import { params } from "@dappnode/params";
import { Consensus, Execution, flagStakerConfigChange } from "@dappnode/stakers";
import { ConsensusClientHoodi, Network, NotificationPayload } from "@dappnode/types";
import { getDockerComposePath } from "@dappnode/utils";
import { resumePendingStarts } from "../../src/dockerNetworkConfigs/resumePendingStarts.js";
import { disconnectDocker } from "../../../dockerApi/test/disconnectDocker.js";

describe("daemons > resumePendingStarts", () => {
  const originalPath = process.env.PATH;
  const originalRepoDir = params.REPO_DIR;
  const originalListContainers = docker.listContainers;
  const originalSendNotification = notifications.sendNotification;
  const signer = "web3signer.dnp.dappnode.eth";
  const teku = ConsensusClientHoodi.Teku;
  const lighthouse = ConsensusClientHoodi.Lighthouse;
  let reconnectDocker: () => void;
  let testDir: string;
  let undoneNetworks: string[];
  let unselected: string[];
  let sent: NotificationPayload[];

  /** Staker component whose selected Hoodi client is `selected` */
  function mockComponent(name: string, selected: string | null): unknown {
    return {
      DbHandlers: Object.fromEntries(
        Object.values(Network).map((network) => [
          network,
          { get: () => (network === Network.Hoodi ? selected : undefined) }
        ])
      ),
      isUnselectedClient: async (dnpName: string) => unselected.includes(dnpName),
      undoInterruptedSwitch: async (network: Network) => {
        undoneNetworks.push(`${name} ${network}`);
      }
    };
  }

  const resume = (selectedConsensus: string | null = null): Promise<void> =>
    resumePendingStarts(
      mockComponent("execution", null) as Execution,
      mockComponent("consensus", selectedConsensus) as Consensus
    );

  /** Names of the packages started */
  const getStarted = (): string[] =>
    fs.readFileSync(path.join(testDir, "commands"), "utf8").split("\n").filter(Boolean);

  function setInterrupted(pendingStarts: Record<string, Partial<db.PendingStart>>): void {
    db.writeMainDbKeysRaw({
      "pending-starts": Object.fromEntries(
        Object.entries(pendingStarts).map(([dnpName, pendingStart]) => [
          dnpName,
          { services: ["main"], runId: "previous", ...pendingStart }
        ])
      )
    });
  }

  beforeEach(() => {
    db.clearMainDb();
    db.clearCacheDb();
    undoneNetworks = [];
    unselected = [];
    sent = [];
    notifications.sendNotification = async (payload) => {
      sent.push(payload);
    };
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), "resume-pending-starts-"));
    params.REPO_DIR = path.join(testDir, "repo");
    for (const dnpName of [signer, teku, lighthouse]) {
      const composePath = getDockerComposePath(dnpName, false);
      fs.mkdirSync(path.dirname(composePath), { recursive: true });
      fs.writeFileSync(composePath, "services:\n  main:\n    image: main:0.1.0\n");
    }
    // Fake docker command that logs the package of each `up`
    fs.writeFileSync(path.join(testDir, "commands"), "");
    fs.writeFileSync(path.join(testDir, "docker"), `#!/bin/sh\nbasename "$(dirname "$3")" >> ${testDir}/commands\n`, {
      mode: 0o755
    });
    process.env.PATH = `${testDir}:${originalPath}`;
    reconnectDocker = disconnectDocker();
    docker.listContainers = (async () => []) as typeof docker.listContainers;
  });

  afterEach(() => {
    process.env.PATH = originalPath;
    params.REPO_DIR = originalRepoDir;
    docker.listContainers = originalListContainers;
    reconnectDocker();
    notifications.sendNotification = originalSendNotification;
    db.clearMainDb();
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  it("Starts what a previous run of the dappmanager was installing or backing up", async () => {
    setInterrupted({ [signer]: { reason: "install" }, [teku]: { reason: "backup" } });
    await resume();

    expect(getStarted()).to.deep.equal([signer, teku]);
    expect(db.pendingStarts.getInterrupted()).to.deep.equal({});
  });

  it("Does not start what was stopped because the disk is full", async () => {
    setInterrupted({ [signer]: { reason: "install" }, [teku]: { reason: "switch", newClient: lighthouse } });
    for (const dnpName of [signer, teku, lighthouse]) db.forgetServicesOnFullDisk(dnpName);
    await resume(teku);

    expect(getStarted()).to.deep.equal([]);
    // The client change is still undone
    expect(Object.keys(db.pendingStarts.getInterrupted())).to.deep.equal([teku]);
  });

  it("Does not touch the operations in progress", async () => {
    setInterrupted({ [teku]: { reason: "install" } });
    db.pendingStarts.set(signer, { services: ["main"], reason: "install" });
    await resume();

    expect(getStarted()).to.deep.equal([teku]);
    expect(db.pendingStarts.get(signer)).to.not.equal(undefined);
  });

  it("Leaves a package that is being updated again to its update", async () => {
    setInterrupted({ [signer]: { reason: "install" } });
    flagPackagesAreInstalling([signer]);
    await resume();
    afterInstall([signer]);

    expect(getStarted()).to.deep.equal([]);
    expect(db.pendingStarts.get(signer)).to.not.equal(undefined);
  });

  it("Does not start a client that is no longer selected", async () => {
    setInterrupted({ [teku]: { reason: "switch", newClient: lighthouse } });
    await resume(lighthouse);

    expect(getStarted()).to.deep.equal([]);
    expect(db.pendingStarts.get(teku)).to.equal(undefined);
  });

  it("Does not start the new client if it could not go back to the selected one", async () => {
    setInterrupted({
      [lighthouse]: { reason: "install" },
      [teku]: { reason: "switch", newClient: lighthouse }
    });
    await resume(teku);

    expect(undoneNetworks).to.include("consensus hoodi");
    expect(getStarted()).to.deep.equal([]);
    expect(Object.keys(db.pendingStarts.getInterrupted())).to.have.members([teku, lighthouse]);
  });

  it("Does not start a client whose first selection did not end", async () => {
    setInterrupted({ [teku]: { reason: "install" } });
    unselected = [teku];
    await resume();

    expect(getStarted()).to.deep.equal([]);
    expect(db.pendingStarts.get(teku)).to.equal(undefined);
  });

  it("Forgets a package that is no longer installed", async () => {
    const removed = "removed.dnp.dappnode.eth";
    setInterrupted({ [removed]: { reason: "install" }, [signer]: { reason: "install" } });
    await resume();

    expect(getStarted()).to.deep.equal([signer]);
    expect(db.pendingStarts.get(removed)).to.equal(undefined);
  });

  it("Tries again a package that can't be started, and tells the user once", async () => {
    fs.writeFileSync(getDockerComposePath(signer, false), "services: invalid: yaml");
    setInterrupted({ [signer]: { reason: "install" }, [teku]: { reason: "install" } });
    await resume();
    expect(getStarted()).to.deep.equal([teku]);
    expect(sent).to.have.length(0);

    for (let i = 0; i < 3; i++) await resume();
    expect(db.pendingStarts.get(signer)).to.not.equal(undefined);
    expect(sent.map(({ title }) => title)).to.deep.equal(["Web3signer could not be started"]);
  });

  it("Waits while the staker configuration is being changed", async () => {
    setInterrupted({ [signer]: { reason: "install" } });
    const onChangeEnd = flagStakerConfigChange(Network.Hoodi);
    await resume();
    onChangeEnd();
    expect(getStarted()).to.deep.equal([]);

    await resume();
    expect(getStarted()).to.deep.equal([signer]);
  });
});
