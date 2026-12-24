import { expect } from "chai";
import fs from "fs";
import os from "os";
import path from "path";
import * as db from "@dappnode/db";
import { docker } from "@dappnode/dockerapi";
import { ComposeFileEditor } from "@dappnode/dockercompose";
import { DappnodeInstaller } from "@dappnode/installer";
import { params } from "@dappnode/params";
import { MevBoost } from "@dappnode/stakers";
import { MevBoostHoodi, Network } from "@dappnode/types";
import { packageStartStop } from "../../../src/calls/packageStartStop.js";
import { dappnodeTools } from "../../../src/mcp/tools.js";
import { disconnectDocker } from "../../../../dockerApi/test/disconnectDocker.js";

describe("Packages that the dappmanager has to start again, and that are stopped before", () => {
  const original = {
    path: process.env.PATH,
    repoDir: params.REPO_DIR,
    listContainers: docker.listContainers,
    getContainer: docker.getContainer,
    fetch: globalThis.fetch
  };
  const installer = {} as DappnodeInstaller; // Not used: nothing is installed
  let reconnectDocker: () => void;
  let testDir: string;
  let onStop: () => void;

  const record = (dnpName: string): void =>
    db.pendingStarts.set(dnpName, { services: [dnpName], reason: "switch", newClient: "other.dnp.dappnode.eth" });

  function mockPackage(dnpName: string, state: string): void {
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
  }

  beforeEach(() => {
    db.clearMainDb();
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), "left-stopped-"));
    params.REPO_DIR = path.join(testDir, "repo");
    // Docker compose and the docker API do nothing
    fs.writeFileSync(path.join(testDir, "docker"), "#!/bin/sh\n", { mode: 0o755 });
    process.env.PATH = `${testDir}:${original.path}`;
    reconnectDocker = disconnectDocker();
    docker.getContainer = (() => ({ stop: async () => onStop() })) as unknown as typeof docker.getContainer;
    onStop = () => undefined;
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
    db.clearMainDb();
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  const geth = "geth.dnp.dappnode.eth";
  const mevBoost = MevBoostHoodi.Mevboost;

  it("Keeps a staking package stopped after deselecting it", async () => {
    mockPackage(mevBoost, "exited");
    record(mevBoost);
    await new MevBoost(installer).setNewMevBoost(Network.Hoodi, null, []);
    expect(db.pendingStarts.get(mevBoost)).to.equal(undefined);
  });

  const stops: Record<string, { dnpName: string; stop: () => Promise<unknown> }> = {
    "the user": { dnpName: geth, stop: () => packageStartStop({ dnpName: geth }) },
    "the MCP tool": {
      dnpName: geth,
      stop: () => dappnodeTools["dappnode_stop_package"].execute({ dnpName: geth })
    }
  };
  for (const [name, { dnpName, stop }] of Object.entries(stops))
    it(`Keeps a package stopped if another operation reads that it runs while ${name} stops it`, async () => {
      mockPackage(dnpName, "running");
      onStop = () => record(dnpName);
      await stop();
      expect(db.pendingStarts.get(dnpName)).to.equal(undefined);
    });
});
