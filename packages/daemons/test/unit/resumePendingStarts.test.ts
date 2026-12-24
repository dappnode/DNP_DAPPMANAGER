import "mocha";
import { expect } from "chai";
import fs from "fs";
import os from "os";
import path from "path";
import * as db from "@dappnode/db";
import { docker } from "@dappnode/dockerapi";
import { params } from "@dappnode/params";
import { Consensus, Execution } from "@dappnode/stakers";
import { ConsensusClientHoodi, Network } from "@dappnode/types";
import { getDockerComposePath } from "@dappnode/utils";
import { resumePendingStarts } from "../../src/dockerNetworkConfigs/resumePendingStarts.js";
import { disconnectDocker } from "../../../dockerApi/test/disconnectDocker.js";

describe("daemons > resumePendingStarts", () => {
  const originalPath = process.env.PATH;
  const originalRepoDir = params.REPO_DIR;
  const originalListContainers = docker.listContainers;
  const signer = "web3signer.dnp.dappnode.eth";
  const teku = ConsensusClientHoodi.Teku;
  const lighthouse = ConsensusClientHoodi.Lighthouse;
  let reconnectDocker: () => void;
  let testDir: string;
  let undoneNetworks: string[];

  /** Staker component whose selected Hoodi client is `selected` */
  function mockComponent(name: string, selected: string | null): unknown {
    return {
      DbHandlers: Object.fromEntries(
        Object.values(Network).map((network) => [
          network,
          { get: () => (network === Network.Hoodi ? selected : undefined) }
        ])
      ),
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
    db.clearMainDb();
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  it("Goes back to the selected client if it was being replaced", async () => {
    setInterrupted({ [teku]: { reason: "switch", newClient: lighthouse } });
    await resume(teku);

    expect(undoneNetworks).to.include("consensus hoodi");
    // It could not go back
    expect(Object.keys(db.pendingStarts.getInterrupted())).to.deep.equal([teku]);
  });

  it("Does not touch the operations in progress", async () => {
    db.pendingStarts.set(teku, { services: ["main"], reason: "switch", newClient: lighthouse });
    await resume(teku);

    expect(undoneNetworks).to.deep.equal([]);
  });

  it("Does not start a client that is no longer selected", async () => {
    setInterrupted({ [teku]: { reason: "switch", newClient: lighthouse } });
    await resume(lighthouse);

    expect(getStarted()).to.deep.equal([]);
    expect(db.pendingStarts.get(teku)).to.equal(undefined);
  });
});
