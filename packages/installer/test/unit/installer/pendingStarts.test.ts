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
import { rollbackPackages } from "../../../src/installer/rollbackPackages.js";
import { runPackages } from "../../../src/installer/runPackages.js";
import { disconnectDocker } from "../../../../dockerApi/test/disconnectDocker.js";

describe("installer > pendingStarts", () => {
  const originalPath = process.env.PATH;
  const originalRepoDir = params.REPO_DIR;
  const originalListContainers = docker.listContainers;
  const signer = "web3signer.dnp.dappnode.eth";
  const geth = "geth.dnp.dappnode.eth";
  const newClient = geth;
  const log = (): void => undefined;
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

  function mockPackage(dnpName: string, services: string[]): InstallPackageData {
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
      containersStatus: {}
    } as unknown as InstallPackageData;
  }

  function mockContainers(dnpName: string, states: Record<string, ContainerState>): void {
    const listOthers = docker.listContainers;
    docker.listContainers = (async (options) => [
      ...(await listOthers(options)),
      ...Object.entries(states).map(([serviceName, State]) => ({
        Id: serviceName,
        Names: [`/DAppNodePackage-${serviceName}.${dnpName}`],
        Image: "image:0.1.0",
        Labels: { "dappnode.dnp.dnpName": dnpName, "dappnode.dnp.serviceName": serviceName },
        Ports: [],
        Mounts: [],
        State,
        Status: ""
      }))
    ]) as unknown as typeof docker.listContainers;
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

  it("Records the services an install has to start until it has started them", async () => {
    mockContainers(signer, { web3signer: "running", brain: "running", flyway: "exited" });
    await runPackages([mockPackage(geth, ["geth"]), mockPackage(signer, ["web3signer", "brain", "flyway"])], log);

    const commands = getCommands();
    expect(commands.map(({ command }) => command)).to.deep.equal([
      "up --no-start --remove-orphans",
      "up --detach",
      "up --no-start --remove-orphans",
      "up --no-start",
      "up --detach web3signer brain"
    ]);
    // The package that follows is recorded from the start
    expect(commands[0].recorded[geth].services).to.deep.equal(["geth"]);
    expect(commands[0].recorded[signer].services).to.deep.equal(["web3signer", "brain"]);
    expect(Object.keys(commands[2].recorded)).to.deep.equal([signer]);
    expect(db.pendingStarts.get(signer)).to.equal(undefined);
  });

  it("Does not record a package that must stay stopped", async () => {
    db.pendingStarts.set(geth, { services: ["geth"], reason: "backup" });
    mockContainers(signer, { web3signer: "exited", brain: "exited" });
    await runPackages([mockPackage(geth, ["geth"]), mockPackage(signer, ["web3signer", "brain"])], log, {
      installStopped: [geth]
    });

    for (const { recorded } of getCommands()) expect(recorded).to.deep.equal({});
  });

  it("Starts what an interrupted update left stopped when the package is updated again", async () => {
    mockContainers(signer, { web3signer: "exited", brain: "running", flyway: "exited" });
    db.pendingStarts.set(signer, { services: ["web3signer"], reason: "install" });
    db.pendingStarts.setInterrupted(signer);
    await runPackages([mockPackage(signer, ["web3signer", "brain", "flyway"])], log);

    const commands = getCommands();
    expect(commands[0].recorded[signer].services).to.deep.equal(["web3signer", "brain"]);
    expect(commands.map(({ command }) => command)).to.include("up --detach web3signer brain");
    expect(db.pendingStarts.get(signer)).to.equal(undefined);
  });

  it("Does not start a package that was stopped after the install began", async () => {
    const pkg = mockPackage(signer, ["web3signer"]);
    // Read before the download
    pkg.containersStatus = { web3signer: { targetStatus: "running", dockerTimeout: undefined } };
    mockContainers(signer, { web3signer: "exited" });
    await runPackages([pkg], log);

    const commands = getCommands();
    expect(commands.map(({ command }) => command)).to.deep.equal(["up --no-start --remove-orphans", "up --no-start"]);
    for (const { recorded } of commands) expect(recorded).to.deep.equal({});
  });

  for (const forgetOn of ["Preparing package...", "Starting package... "])
    it(`Does not start a package that the user stops at "${forgetOn}"`, async () => {
      mockContainers(signer, { web3signer: "running" });
      await runPackages([mockPackage(signer, ["web3signer"])], (_dnpName, message) => {
        if (message !== forgetOn) return;
        docker.listContainers = (async () => []) as typeof docker.listContainers;
        mockContainers(signer, { web3signer: "exited" });
        db.forgetServicesToStart(signer);
      });

      expect(getCommands().map(({ command }) => command)).to.not.include("up --detach");
      expect(db.pendingStarts.get(signer)).to.equal(undefined);
    });

  it("Does not start a package that the user stopped during an update that is rolled back", async () => {
    const pkg = mockPackage(signer, ["web3signer"]);
    mockContainers(signer, { web3signer: "created" });
    pkg.forgetMark = db.getForgetMark();
    db.forgetServicesToStart(signer);
    await rollbackPackages([pkg], log);

    expect(getCommands().map(({ command }) => command)).to.deep.equal(["up --no-start"]);
  });

  it("Leaves a package that is being backed up to its backup", async () => {
    mockContainers(signer, { web3signer: "exited" });
    db.pendingStarts.set(signer, { services: ["web3signer"], reason: "backup" });
    await runPackages([mockPackage(signer, ["web3signer"])], log);

    expect(getCommands().map(({ command }) => command)).to.not.include("up --detach");
    expect(db.pendingStarts.get(signer)?.reason).to.equal("backup");
  });

  it("Starts a package whose backup ends while the ones before it are installed", async () => {
    mockContainers(geth, { geth: "running" });
    mockContainers(signer, { web3signer: "exited" });
    db.pendingStarts.set(signer, { services: ["web3signer"], reason: "backup" });
    await runPackages([mockPackage(geth, ["geth"]), mockPackage(signer, ["web3signer"])], (dnpName, message) => {
      if (dnpName !== geth || message !== "Starting package... ") return;
      docker.listContainers = (async () => []) as typeof docker.listContainers;
      mockContainers(geth, { geth: "created" });
      mockContainers(signer, { web3signer: "running" });
      db.pendingStarts.remove(signer);
    });

    const commands = getCommands();
    expect(commands[commands.length - 1].command).to.equal("up --detach");
    expect(db.pendingStarts.get(signer)).to.equal(undefined);
  });

  it("Leaves a client that is being replaced to its change", async () => {
    mockContainers(signer, { web3signer: "running" });
    await runPackages([mockPackage(signer, ["web3signer"])], (_dnpName, message) => {
      if (message !== "Starting package... ") return;
      docker.listContainers = (async () => []) as typeof docker.listContainers;
      mockContainers(signer, { web3signer: "created" });
      db.pendingStarts.set(signer, { services: ["web3signer"], reason: "switch", newClient });
    });

    expect(getCommands().map(({ command }) => command)).to.not.include("up --detach");
    expect(db.pendingStarts.get(signer)?.reason).to.equal("switch");
  });

  it("Does not record core, which must only run when it's installed", async () => {
    await runPackages([mockPackage(params.coreDnpName, ["core"])], log);

    for (const { recorded } of getCommands()) expect(recorded).to.deep.equal({});
  });

  it("Removes the record when the install is rolled back", async () => {
    db.pendingStarts.set(geth, { services: ["geth"], reason: "install" });
    db.pendingStarts.set(signer, { services: ["web3signer"], reason: "install" });
    await rollbackPackages(
      [mockPackage(geth, ["geth"]), { ...mockPackage(signer, ["web3signer"]), isUpdate: false }],
      log
    );

    const commands = getCommands();
    expect(commands.map(({ command }) => command)).to.deep.equal(["up --detach", "rm --force --stop"]);
    // A package that was not installed is never started later
    expect(Object.keys(commands[0].recorded)).to.deep.equal([geth]);
    expect(db.pendingStarts.get(geth)).to.equal(undefined);
  });

  it("Leaves the services for later if the previous version can't be started either", async () => {
    db.pendingStarts.set(geth, { services: ["geth"], reason: "install" });
    fs.writeFileSync(path.join(testDir, "docker"), "#!/bin/sh\nexit 1\n");
    await rollbackPackages([mockPackage(geth, ["geth"])], log);

    expect(Object.keys(db.pendingStarts.getInterrupted())).to.deep.equal([geth]);
  });

  it("Starts what an interrupted update left stopped if the next one fails before it's reached", async () => {
    // Read before the download
    const containersStatus: ContainersStatus = {
      web3signer: { targetStatus: "stopped", dockerTimeout: undefined },
      brain: { targetStatus: "running", dockerTimeout: undefined },
      flyway: { targetStatus: "stopped", dockerTimeout: undefined }
    };
    db.pendingStarts.set(signer, { services: ["web3signer"], reason: "install" });
    db.pendingStarts.setInterrupted(signer);
    await rollbackPackages([{ ...mockPackage(signer, ["web3signer", "brain", "flyway"]), containersStatus }], log);

    expect(getCommands().map(({ command }) => command)).to.deep.equal([
      "up --no-start",
      "up --detach web3signer brain"
    ]);
    expect(db.pendingStarts.get(signer)).to.equal(undefined);
  });

  it("Keeps the record of a client that could not be switched back", async () => {
    db.pendingStarts.set(geth, { services: ["geth"], reason: "switch", newClient: "besu.public.dappnode.eth" });
    await runPackages([mockPackage(geth, ["geth"])], log);

    expect(db.pendingStarts.get(geth)?.reason).to.equal("switch");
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
