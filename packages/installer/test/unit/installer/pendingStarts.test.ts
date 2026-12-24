import "mocha";
import { expect } from "chai";
import fs from "fs";
import os from "os";
import path from "path";
import * as db from "@dappnode/db";
import { docker, withComposeLock } from "@dappnode/dockerapi";
import { ComposeEditor } from "@dappnode/dockercompose";
import { params } from "@dappnode/params";
import { ContainersStatus, ContainerState, InstallPackageData } from "@dappnode/types";
import { getDockerComposePath } from "@dappnode/utils";
import { startPendingServices } from "../../../src/installer/pendingStarts.js";
import { disconnectDocker } from "../../../../dockerApi/test/disconnectDocker.js";

describe("installer > pendingStarts", () => {
  const originalPath = process.env.PATH;
  const originalRepoDir = params.REPO_DIR;
  const originalListContainers = docker.listContainers;
  const signer = "web3signer.dnp.dappnode.eth";
  const newClient = "geth.dnp.dappnode.eth";
  let reconnectDocker: () => void;
  let testDir: string;

  /** `docker compose` commands run, without the compose path, and what was recorded when they ran */
  function getCommands(): { command: string; recorded: Record<string, db.PendingStart> }[] {
    const lines = fs.readFileSync(path.join(testDir, "commands"), "utf8").split("\n").filter(Boolean);
    return lines.map((line) => {
      const [command, mainDb] = line.split("|");
      return { command, recorded: JSON.parse(mainDb)["pending-starts"] ?? {} };
    });
  }

  function mockPackage(dnpName: string, services: string[], stopped: string[] = []): InstallPackageData {
    const composePath = getDockerComposePath(dnpName, false);
    const compose = new ComposeEditor({
      version: "3.5",
      services: Object.fromEntries(
        services.map((serviceName) => [
          serviceName,
          { image: `${serviceName}.${dnpName}:0.1.0`, container_name: `DAppNodePackage-${serviceName}.${dnpName}` }
        ])
      )
    });
    compose.writeTo(composePath);
    const containersStatus: ContainersStatus = Object.fromEntries(
      stopped.map((serviceName) => [serviceName, { targetStatus: "stopped", dockerTimeout: undefined }])
    );
    const file = (name: string): string => path.join(testDir, `${dnpName}-${name}`);
    return {
      dnpName,
      isCore: false,
      isUpdate: true,
      composePath,
      composeBackupPath: file("compose-backup"),
      manifestPath: file("manifest"),
      manifestBackupPath: file("manifest-backup"),
      imagePath: file("image"),
      compose: compose.compose,
      manifest: {},
      containersStatus
    } as unknown as InstallPackageData;
  }

  function mockContainers(dnpName: string, states: Record<string, ContainerState>): void {
    docker.listContainers = (async () =>
      Object.entries(states).map(([serviceName, State]) => ({
        Id: serviceName,
        Names: [`/DAppNodePackage-${serviceName}.${dnpName}`],
        Image: "image:0.1.0",
        Labels: { "dappnode.dnp.dnpName": dnpName, "dappnode.dnp.serviceName": serviceName },
        Ports: [],
        Mounts: [],
        State,
        Status: ""
      }))) as unknown as typeof docker.listContainers;
  }

  beforeEach(() => {
    db.clearMainDb();
    db.clearCacheDb();
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), "pending-starts-"));
    params.REPO_DIR = path.join(testDir, "repo");
    // Fake docker command that logs its arguments and the main db
    fs.writeFileSync(path.join(testDir, "commands"), "");
    fs.writeFileSync(
      path.join(testDir, "docker"),
      `#!/bin/sh
shift 3
echo "$*|$(tr -d '\\n' < ${params.DB_MAIN_PATH})" >> ${testDir}/commands
`,
      { mode: 0o755 }
    );
    process.env.PATH = `${testDir}:${originalPath}`;
    reconnectDocker = disconnectDocker();
    docker.listContainers = (async () => []) as typeof docker.listContainers;
  });

  afterEach(() => {
    process.env.PATH = originalPath;
    params.REPO_DIR = originalRepoDir;
    docker.listContainers = originalListContainers;
    reconnectDocker();
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  describe("startPendingServices", () => {
    it("Starts only the recorded services", async () => {
      mockPackage(signer, ["web3signer", "brain", "flyway"]);
      mockContainers(signer, { web3signer: "created", brain: "exited", flyway: "exited" });
      db.pendingStarts.set(signer, { services: ["web3signer"], reason: "switch", newClient });
      await startPendingServices(signer);

      expect(getCommands().map(({ command }) => command)).to.deep.equal(["up --no-start", "up --detach web3signer"]);
      expect(db.pendingStarts.get(signer)).to.equal(undefined);
    });

    it("Does nothing for a package that is not recorded", async () => {
      mockPackage(signer, ["web3signer"]);
      mockContainers(signer, { web3signer: "exited" });
      await startPendingServices(signer);

      expect(getCommands()).to.deep.equal([]);
    });

    it("Starts nothing if the user stops the package while another operation is in progress", async () => {
      mockPackage(signer, ["web3signer"]);
      mockContainers(signer, { web3signer: "created" });
      db.pendingStarts.set(signer, { services: ["web3signer"], reason: "switch", newClient });
      let started: Promise<void> | undefined;
      await withComposeLock(getDockerComposePath(signer, false), async () => {
        started = startPendingServices(signer);
        db.forgetServicesToStart(signer);
      });
      await started;
      expect(getCommands().map(({ command }) => command)).to.deep.equal(["up --no-start"]);
    });

    it("Keeps the record of an operation that starts meanwhile", async () => {
      mockPackage(signer, ["web3signer"]);
      mockContainers(signer, { web3signer: "created" });
      db.pendingStarts.set(signer, { services: ["web3signer"], reason: "switch", newClient });
      const started = startPendingServices(signer);
      db.pendingStarts.set(signer, { services: ["web3signer"], reason: "switch", newClient: "other.dnp.dappnode.eth" });
      await started;

      expect(db.pendingStarts.get(signer)?.newClient).to.equal("other.dnp.dappnode.eth");
    });
  });
});
