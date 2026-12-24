import { expect } from "chai";
import fs from "fs";
import os from "os";
import path from "path";
import * as db from "@dappnode/db";
import { docker } from "@dappnode/dockerapi";
import { ComposeFileEditor } from "@dappnode/dockercompose";
import { DappnodeInstaller } from "@dappnode/installer";
import { setOptimismConfig } from "@dappnode/optimism";
import { ethicalMetricsDnpName } from "@dappnode/ethicalmetrics";
import { params } from "@dappnode/params";
import { MevBoost } from "@dappnode/stakers";
import { MevBoostHoodi, Network, optimismNode } from "@dappnode/types";
import { disableEthicalMetrics } from "../../../src/calls/disableEthicalMetrics.js";
import { packageStartStop } from "../../../src/calls/packageStartStop.js";
import { dappnodeTools } from "../../../src/mcp/tools.js";
import { disconnectDocker } from "../../../../dockerApi/test/disconnectDocker.js";

describe("Packages stopped by the disk usage daemon, and then by the user", () => {
  const original = {
    path: process.env.PATH,
    repoDir: params.REPO_DIR,
    listContainers: docker.listContainers,
    getContainer: docker.getContainer,
    fetch: globalThis.fetch
  };
  const other = "DAppNodePackage-other.dnp.dappnode.eth";
  const installer = {} as DappnodeInstaller; // Not used: nothing is installed
  let reconnectDocker: () => void;
  let testDir: string;
  let onStop: () => void;

  /** Package that is already stopped by default, waiting to be started again */
  function mockPackage(dnpName: string, state = "exited"): void {
    const containerName = `DAppNodePackage-${dnpName}`;
    const composePath = ComposeFileEditor.getComposePath(dnpName, false);
    fs.mkdirSync(path.dirname(composePath), { recursive: true });
    fs.writeFileSync(
      composePath,
      `
version: "3.5"
services:
  ${dnpName}:
    image: ${dnpName}:0.1.0
    container_name: ${containerName}
`
    );
    docker.listContainers = (async () => [
      {
        Id: "1",
        Names: [`/${containerName}`],
        Image: `${dnpName}:0.1.0`,
        Created: 1,
        Ports: [],
        Mounts: [],
        State: state,
        Status: "",
        Labels: { "dappnode.dnp.dnpName": dnpName, "dappnode.dnp.version": "0.1.0" }
      }
    ]) as unknown as typeof docker.listContainers;
    db.diskUsageStoppedContainers.set({ [containerName]: 1, [other]: 1 });
  }

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), "disk-usage-stopped-"));
    params.REPO_DIR = path.join(testDir, "repo");
    // Docker compose and the docker API do nothing
    fs.writeFileSync(path.join(testDir, "docker"), "#!/bin/sh\n", { mode: 0o755 });
    process.env.PATH = `${testDir}:${original.path}`;
    reconnectDocker = disconnectDocker();
    docker.getContainer = (() => ({ stop: async () => onStop() })) as unknown as typeof docker.getContainer;
    onStop = () => undefined;
    // No request to the server of ethical metrics
    globalThis.fetch = async () => {
      throw Error("fetch failed");
    };
  });

  afterEach(() => {
    process.env.PATH = original.path;
    params.REPO_DIR = original.repoDir;
    docker.listContainers = original.listContainers;
    docker.getContainer = original.getContainer;
    reconnectDocker();
    globalThis.fetch = original.fetch;
    db.diskUsageStoppedContainers.set({});
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  it("Keeps it stopped after stopping it with the MCP tool", async () => {
    mockPackage("geth.dnp.dappnode.eth");
    await dappnodeTools["dappnode_stop_package"].execute({ dnpName: "geth.dnp.dappnode.eth" });
    expect(db.diskUsageStoppedContainers.get()).to.deep.equal({ [other]: 1 });
  });

  it("Keeps a staking package stopped after deselecting it", async () => {
    mockPackage(MevBoostHoodi.Mevboost);
    await new MevBoost(installer).setNewMevBoost(Network.Hoodi, null, []);
    expect(db.diskUsageStoppedContainers.get()).to.deep.equal({ [other]: 1 });
  });

  it("Keeps an optimism package stopped after deselecting it", async () => {
    mockPackage(optimismNode);
    await setOptimismConfig(installer, { archive: false });
    expect(db.diskUsageStoppedContainers.get()).to.deep.equal({ [other]: 1 });
  });

  it("Keeps ethical metrics stopped after disabling it", async () => {
    mockPackage(ethicalMetricsDnpName);
    await disableEthicalMetrics();
    expect(db.diskUsageStoppedContainers.get()).to.deep.equal({ [other]: 1 });
  });

  const geth = "geth.dnp.dappnode.eth";
  const stops: Record<string, { dnpName: string; stop: () => Promise<unknown> }> = {
    "the user": { dnpName: geth, stop: () => packageStartStop({ dnpName: geth }) },
    "the MCP tool": {
      dnpName: geth,
      stop: () => dappnodeTools["dappnode_stop_package"].execute({ dnpName: geth })
    },
    "a change of the optimism configuration": {
      dnpName: optimismNode,
      stop: () => setOptimismConfig(installer, { archive: false })
    },
    "disabling ethical metrics": { dnpName: ethicalMetricsDnpName, stop: () => disableEthicalMetrics() }
  };
  for (const [name, { dnpName, stop }] of Object.entries(stops))
    it(`Keeps a package stopped if the disk usage daemon records it while ${name} stops it`, async () => {
      mockPackage(dnpName, "running");
      db.diskUsageStoppedContainers.set({ [other]: 1 });
      onStop = () => db.diskUsageStoppedContainers.set({ [`DAppNodePackage-${dnpName}`]: 1, [other]: 1 });
      await stop();
      expect(db.diskUsageStoppedContainers.get()).to.deep.equal({ [other]: 1 });
    });
});
