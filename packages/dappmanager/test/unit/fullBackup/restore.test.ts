import fs from "fs";
import path from "path";
import zlib from "zlib";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import { expect } from "chai";
import tar from "tar-stream";
import * as db from "@dappnode/db";
import { params } from "@dappnode/params";
import { flagStakerConfigChange } from "@dappnode/stakers";
import {
  FullBackupManifest,
  FullBackupRestoreMode,
  FullBackupRestorePackagePlan,
  InstalledPackageData,
  Network,
  PackageContainer,
  UserSettings
} from "@dappnode/types";
import { createFullBackup, FullBackupDeps, writeFullBackup } from "../../../src/fullBackup/create.js";
import { createDecryptStream, createEncryptStream, EncryptOptions } from "../../../src/fullBackup/format.js";
import { extractBackup } from "../../../src/fullBackup/read.js";
import {
  ensureContainerDir,
  getRestoreDir,
  getRestoreStatus,
  orderPackageSteps,
  resumeRestoreIfInterrupted,
  RestoreDeps,
  startRestore,
  waitForRestoreJob,
  withCurrentGlobalEnvs
} from "../../../src/fullBackup/restore.js";

const fast: EncryptOptions = { kdf: { log2N: 14, r: 8, p: 1 } };
const password = "backup password 123";
const app = "app.dnp.dappnode.eth";
const signer = "web3signer.dnp.dappnode.eth";
const outDir = path.join(params.TEMP_TRANSFER_DIR, "restore-test");

function container(dnpName: string, running = true): PackageContainer {
  return {
    containerName: `DAppNodePackage-${dnpName}`,
    serviceName: dnpName,
    dnpName,
    running,
    volumes: [{ host: "/x", container: "/data", name: `${dnpName}_data` }]
  } as unknown as PackageContainer;
}

function installedPkg(dnpName: string, version: string, running = true): InstalledPackageData {
  return {
    dnpName,
    version,
    isCore: false,
    containers: [container(dnpName, running)]
  } as unknown as InstalledPackageData;
}

function writePackageFiles(dnpName: string, version: string, env: Record<string, string>, stakerNetwork = false): void {
  const dir = path.join(params.REPO_DIR, dnpName);
  fs.mkdirSync(dir, { recursive: true });
  const envYaml = Object.entries(env)
    .map(([k, v]) => `      ${k}: "${v}"`)
    .join("\n");
  const serviceNetworks = stakerNetwork
    ? "    networks:\n      mainnet_network:\n        aliases:\n          - execution.mainnet.staker.dappnode\n"
    : "";
  const rootNetworks = stakerNetwork ? "networks:\n  mainnet_network:\n    external: true\n" : "";
  fs.writeFileSync(
    path.join(dir, "docker-compose.yml"),
    `version: "3.5"\nservices:\n  ${dnpName}:\n    image: ${dnpName}:${version}\n    environment:\n${envYaml}\n${serviceNetworks}${rootNetworks}`
  );
  fs.writeFileSync(
    path.join(dir, "dappnode_package.json"),
    JSON.stringify({ name: dnpName, version, backup: [{ name: "data", path: "/data/keys" }] })
  );
}

/** Create a real encrypted backup of a node with `app` and `web3signer` */
async function createBackupFile(appRunning = true): Promise<string> {
  db.dappnodeWebName.set("old node");
  db.telegramToken.set("telegram-secret");
  db.dyndnsIdentity.set({ address: "0xold", privateKey: "0xoldkey", publicKey: "0xoldpub" });
  db.writeMainDbKeysRaw({
    "execution-client-mainnet": app,
    "auto-update-settings": { "my-packages": { enabled: true } }
  });
  writePackageFiles(app, "1.0.0", { FOO: "from-backup", _DAPPNODE_GLOBAL_DOMAIN: "old.dyndns.dappnode.io" }, true);
  writePackageFiles(signer, "2.0.0", { BAR: "x" });
  fs.mkdirSync(path.dirname(params.ADMIN_PASSWORDS_JSON_FILE), { recursive: true });
  fs.writeFileSync(params.ADMIN_PASSWORDS_JSON_FILE, JSON.stringify({ oldadmin: "$2a$10$old" }));

  const deps: FullBackupDeps = {
    listPackages: async () => [installedPkg(app, "1.0.0", appRunning), installedPkg(signer, "2.0.0")],
    getArchive: async (containerName) => Readable.from([Buffer.from(`DATA-OF-${containerName}`)]),
    getHttpsMappings: async () => [{ fromSubdomain: "app", dnpName: app, serviceName: app, port: 80, external: false }],
    stopForBackup: async () => async () => undefined,
    brainClient: () => {
      throw Error("No Staking Brain in this test");
    },
    waitForBrain: async () => undefined
  };
  const { filePath } = await writeFullBackup({ password, outDir, encryptOptions: fast, deps });
  return filePath;
}

const EXECUTION_KEY = "execution-client-mainnet";
const geth = "geth.dnp.dappnode.eth";
const nethermind = "nethermind.public.dappnode.eth";
const hoodiGeth = "hoodi-geth.dnp.dappnode.eth";

/**
 * Backup of a node that stakes on mainnet with geth and still has
 * nethermind installed, plus a hoodi client with no staker config
 */
async function createStakerBackupFile(stopped = [nethermind]): Promise<string> {
  db.clearMainDb();
  db.writeMainDbKeysRaw({ [EXECUTION_KEY]: geth });
  const clients = [geth, nethermind, hoodiGeth];
  for (const dnpName of clients) writePackageFiles(dnpName, "1.0.0", { FOO: "x" });
  const deps: FullBackupDeps = {
    listPackages: async () => clients.map((dnpName) => installedPkg(dnpName, "1.0.0", !stopped.includes(dnpName))),
    getArchive: async (containerName) => Readable.from([Buffer.from(`DATA-OF-${containerName}`)]),
    getHttpsMappings: async () => [],
    stopForBackup: async () => async () => undefined,
    brainClient: () => {
      throw Error("No Staking Brain in this test");
    },
    waitForBrain: async () => undefined
  };
  const { filePath } = await writeFullBackup({
    password,
    outDir: path.join(outDir, "staker"),
    encryptOptions: fast,
    deps
  });
  for (const dnpName of clients) fs.rmSync(path.join(params.REPO_DIR, dnpName), { recursive: true, force: true });
  return filePath;
}

const multi = "multi.dnp.dappnode.eth";
const multiStateless = "multi-stateless.dnp.dappnode.eth";

/**
 * Backup of two packages with services `api` and `worker` of which only
 * `api` runs: one with backup data, one without
 */
async function createMultiServiceBackupFile(): Promise<string> {
  const packages = [multi, multiStateless];
  for (const dnpName of packages) {
    const dir = path.join(params.REPO_DIR, dnpName);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "docker-compose.yml"),
      `version: "3.5"\nservices:\n  api:\n    image: api:1.0.0\n  worker:\n    image: worker:1.0.0\n`
    );
    const backup = dnpName === multi ? [{ name: "data", path: "/data/keys" }] : [];
    fs.writeFileSync(
      path.join(dir, "dappnode_package.json"),
      JSON.stringify({ name: dnpName, version: "1.0.0", backup })
    );
  }
  const pkg = (dnpName: string): InstalledPackageData =>
    ({
      dnpName,
      version: "1.0.0",
      isCore: false,
      containers: ["api", "worker"].map((serviceName) => ({
        ...container(dnpName, serviceName === "api"),
        containerName: `DAppNodePackage-${serviceName}.${dnpName}`,
        serviceName
      }))
    }) as unknown as InstalledPackageData;
  const deps: FullBackupDeps = {
    listPackages: async () => packages.map(pkg),
    getArchive: async (containerName) => Readable.from([Buffer.from(`DATA-OF-${containerName}`)]),
    getHttpsMappings: async () => [],
    stopForBackup: async () => async () => undefined,
    brainClient: () => {
      throw Error("No Staking Brain in this test");
    },
    waitForBrain: async () => undefined
  };
  const { filePath } = await writeFullBackup({
    password,
    outDir: path.join(outDir, "multi"),
    encryptOptions: fast,
    deps
  });
  for (const dnpName of packages) fs.rmSync(path.join(params.REPO_DIR, dnpName), { recursive: true, force: true });
  return filePath;
}

/** The same backup as one made before the running services were recorded */
async function withoutRunningServices(filePath: string): Promise<string> {
  const entries: { name: string; data: Buffer }[] = [];
  const extract = tar.extract();
  extract.on("entry", (header, stream, next) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    stream.on("end", () => {
      entries.push({ name: header.name, data: Buffer.concat(chunks) });
      next();
    });
  });
  await pipeline(fs.createReadStream(filePath), createDecryptStream(password), zlib.createGunzip(), extract);
  const manifest = JSON.parse(entries[0].data.toString()) as FullBackupManifest;
  for (const pkg of manifest.packages) delete pkg.runningServices;
  entries[0].data = Buffer.from(JSON.stringify(manifest));
  const pack = tar.pack();
  for (const { name, data } of entries) pack.entry({ name, mode: 0o600 }, data);
  pack.finalize();
  const oldPath = filePath.replace(/\.dnbackup$/, "-old.dnbackup");
  await pipeline(pack, zlib.createGzip(), await createEncryptStream(password, fast), fs.createWriteStream(oldPath));
  return oldPath;
}

/** What the node looked like when a package was installed */
interface InstallSnapshot {
  executionClient: unknown;
  heldStopped: string[];
}

/** Fake node: records every effect the restore performs */
function fakeNode(initial: InstalledPackageData[]): {
  deps: RestoreDeps;
  calls: string[];
  installs: UserSettings[];
  atInstall: Record<string, InstallSnapshot>;
} {
  const packages = new Map(initial.map((p) => [p.dnpName, p]));
  const calls: string[] = [];
  const installs: UserSettings[] = [];
  const atInstall: Record<string, InstallSnapshot> = {};
  const deps: RestoreDeps = {
    listPackages: async () => [...packages.values()],
    installPackage: async ({ dnpName, version, userSettings, start }) => {
      calls.push(`install ${dnpName}@${version}${start ? "" : " stopped"}`);
      installs.push(userSettings);
      atInstall[dnpName] = {
        executionClient: db.readMainDbRaw()[EXECUTION_KEY],
        heldStopped: db.fullBackupRestoreHeldStopped.get()
      };
      packages.set(dnpName, installedPkg(dnpName, version, start));
    },
    applySettings: async ({ dnpName, userSettings, start }) => {
      calls.push(`apply ${dnpName}${start ? "" : " stopped"}`);
      installs.push(userSettings);
      const pkg = packages.get(dnpName);
      if (pkg) packages.set(dnpName, installedPkg(dnpName, pkg.version, start));
    },
    startPackage: async (dnpName) => {
      const held = db.fullBackupRestoreHeldStopped.get().includes(dnpName) ? " while held" : "";
      calls.push(`start ${dnpName}${held}`);
    },
    removePackage: async (dnpName) => {
      calls.push(`remove ${dnpName}`);
      packages.delete(dnpName);
    },
    pathExists: async () => true,
    putArchive: async (containerName, dirPath, tarFile) => {
      calls.push(`put ${containerName} ${dirPath} ${fs.readFileSync(tarFile, "utf8")}`);
    },
    stopContainer: async (name) => {
      calls.push(`stop ${name}`);
    },
    getHttpsMappings: async () => [],
    addHttpsMapping: async (mapping) => {
      calls.push(`https ${mapping.fromSubdomain}`);
    },
    writeSafetySnapshot: async () => {
      calls.push("snapshot");
      return "DNCORE/full-backup-snapshots/snapshot.dnbackup";
    },
    getGlobalEnvs: () => ({ _DAPPNODE_GLOBAL_DOMAIN: "new.dyndns.dappnode.io" }),
    refreshGlobalEnvFile: () => undefined,
    applyStakerSelections: async () => {
      calls.push("apply-staker-selections");
    },
    progress: () => undefined,
    clearProgress: () => {
      calls.push("clear-progress");
    },
    brainClient: () => {
      throw Error("No Staking Brain in this test");
    },
    waitForBrain: async () => undefined
  };
  return { deps, calls, installs, atInstall };
}

/** A tar like the docker archive API returns for one file */
async function writeItemTar(filePath: string, owner: { uid: number; gid: number }): Promise<void> {
  const pack = tar.pack();
  pack.entry({ name: path.basename(filePath), mode: 0o600, ...owner }, "SECRET");
  pack.finalize();
  const chunks: Buffer[] = [];
  for await (const chunk of pack) chunks.push(chunk as Buffer);
  fs.writeFileSync(filePath, Buffer.concat(chunks));
}

async function listTarEntries(data: Buffer): Promise<string[]> {
  const entries: string[] = [];
  const extract = tar.extract();
  extract.on("entry", (header, stream, next) => {
    entries.push(`${header.type} ${header.name} ${header.mode?.toString(8)} ${header.uid}:${header.gid}`);
    stream.on("end", next);
    stream.resume();
  });
  await new Promise<void>((resolve, reject) => {
    extract.on("finish", resolve);
    extract.on("error", reject);
    extract.end(data);
  });
  return entries;
}

/** Restore onto a node with no settings of its own, returns the effects */
async function restoreCalls(
  filePath: string,
  mode: FullBackupRestoreMode,
  installed: InstalledPackageData[] = []
): Promise<string[]> {
  db.clearMainDb();
  fs.rmSync(getRestoreDir(), { recursive: true, force: true });
  const { deps, calls } = fakeNode(installed);
  await startRestore({ filePath, password, mode, confirmValidatorsOff: true, deps });
  await waitForRestoreJob();
  const status = getRestoreStatus();
  expect(status.status, JSON.stringify(status.steps)).to.equal("done");
  return calls;
}

async function expectRejects(promise: Promise<unknown>, message: RegExp): Promise<void> {
  try {
    await promise;
  } catch (e) {
    expect((e as Error).message).to.match(message);
    return;
  }
  throw Error("Expected rejection");
}

describe("fullBackup / restore", () => {
  let backupFile: string;
  let adminPasswordsBefore: string | null;

  before(async () => {
    adminPasswordsBefore = fs.existsSync(params.ADMIN_PASSWORDS_JSON_FILE)
      ? fs.readFileSync(params.ADMIN_PASSWORDS_JSON_FILE, "utf8")
      : null;
    db.clearMainDb();
    db.clearCacheDb();
    backupFile = await createBackupFile();
  });

  beforeEach(() => {
    db.clearMainDb();
    db.clearCacheDb();
    fs.rmSync(getRestoreDir(), { recursive: true, force: true });
    fs.writeFileSync(params.ADMIN_PASSWORDS_JSON_FILE, JSON.stringify({ newadmin: "$2a$10$new" }));
  });

  after(() => {
    db.clearMainDb();
    db.clearCacheDb();
    fs.rmSync(getRestoreDir(), { recursive: true, force: true });
    fs.rmSync(params.TEMP_TRANSFER_DIR, { recursive: true, force: true });
    for (const dnpName of [app, signer])
      fs.rmSync(path.join(params.REPO_DIR, dnpName), { recursive: true, force: true });
    if (adminPasswordsBefore === null) fs.rmSync(params.ADMIN_PASSWORDS_JSON_FILE, { force: true });
    else fs.writeFileSync(params.ADMIN_PASSWORDS_JSON_FILE, adminPasswordsBefore);
  });

  it("clones a node onto a fresh one", async () => {
    db.dappnodeWebName.set("fresh node");
    db.writeMainDbKeysRaw({ "auto-update-settings": { "my-packages": { enabled: false } } });
    const { deps, calls, installs, atInstall } = fakeNode([]);

    await startRestore({ filePath: backupFile, password, mode: "clone", confirmValidatorsOff: true, deps });
    await waitForRestoreJob();

    const status = getRestoreStatus();
    expect(status.status, JSON.stringify(status.steps)).to.equal("done");
    expect(status).to.not.have.property("packagePlans");
    expect(status.safetySnapshot).to.equal("DNCORE/full-backup-snapshots/snapshot.dnbackup");
    expect(calls[0]).to.equal("snapshot");
    expect(calls).to.include(`install ${app}@1.0.0 stopped`);
    expect(calls).to.include(`install ${signer}@2.0.0 stopped`);
    expect(calls).to.include(`put DAppNodePackage-${app} /data DATA-OF-DAppNodePackage-${app}`);
    expect(calls).to.include("https app");

    // Data is written with the package stopped; validators stay stopped
    // Packages are installed stopped, get their data, then start; validators
    // are never started
    const appPut = calls.indexOf(`put DAppNodePackage-${app} /data DATA-OF-DAppNodePackage-${app}`);
    expect(calls.indexOf(`install ${app}@1.0.0 stopped`)).to.be.lessThan(appPut);
    expect(calls.indexOf(`start ${app}`)).to.be.greaterThan(appPut);
    expect(calls).to.include(`install ${signer}@2.0.0 stopped`);
    expect(calls).to.not.include(`start ${signer}`);
    expect(calls.some((c) => c.startsWith("stop "))).to.equal(false);
    expect(status.stoppedValidators).to.deep.equal([signer]);

    // While a package waits for its data nothing else may start it; a
    // validator stays held after the restore
    expect(atInstall[app].heldStopped).to.include(app);
    expect(calls).to.include(`start ${app}`);
    expect(db.fullBackupRestoreHeldStopped.get()).to.deep.equal([signer]);

    // A staker client is selected only once its package is installed, and
    // the selection is then applied to the packages
    expect(atInstall[app].executionClient).to.equal(undefined);
    expect(calls.indexOf("apply-staker-selections")).to.be.greaterThan(calls.indexOf(`start ${app}`));
    expect(calls[calls.length - 1]).to.equal("clear-progress");

    // Global envs baked into the compose get this node's current values, and
    // a clone keeps the staker network
    const appSettings = installs.find((s) => s.environment?.[app]);
    expect(appSettings?.networks?.serviceNetworks?.[app]).to.have.property("mainnet_network");
    expect(appSettings?.environment?.[app]).to.deep.equal({
      FOO: "from-backup",
      _DAPPNODE_GLOBAL_DOMAIN: "new.dyndns.dappnode.io"
    });

    // Settings, identity and admin login come from the backup
    const mainDb = db.readMainDbRaw();
    expect(mainDb["dappnode-web-name"]).to.equal("old node");
    expect(mainDb["dyndns-identity"]).to.deep.equal({
      address: "0xold",
      privateKey: "0xoldkey",
      publicKey: "0xoldpub"
    });
    expect(mainDb["execution-client-mainnet"]).to.equal(app);
    expect(mainDb["auto-update-settings"]).to.deep.equal({ "my-packages": { enabled: true } });
    expect(JSON.parse(fs.readFileSync(params.ADMIN_PASSWORDS_JSON_FILE, "utf8"))).to.deep.equal({
      oldadmin: "$2a$10$old"
    });
    expect(status.steps[status.steps.length - 1].id).to.equal("admin-login");

    // Decrypted content is removed
    expect(fs.existsSync(path.join(getRestoreDir(), "extracted"))).to.equal(false);
  });

  it("merges into a node with its own packages and staker selection", async () => {
    db.dappnodeWebName.set("this node");
    db.writeMainDbKeysRaw({
      "execution-client-mainnet": "geth.dnp.dappnode.eth",
      "auto-update-settings": { "my-packages": { enabled: true }, [app]: { enabled: true } }
    });
    const { deps, calls, installs } = fakeNode([
      installedPkg(app, "1.0.0"),
      installedPkg("other.dnp.dappnode.eth", "1.0.0")
    ]);

    await startRestore({ filePath: backupFile, password, mode: "merge", confirmValidatorsOff: true, deps });
    await waitForRestoreJob();

    const status = getRestoreStatus();
    expect(status.status, JSON.stringify(status.steps)).to.equal("done");
    // Same version installed: settings applied, data kept
    expect(calls).to.include(`apply ${app}`);
    expect(calls.some((c) => c.startsWith(`put DAppNodePackage-${app}`))).to.equal(false);
    // Missing validator package: installed with its data and left stopped
    expect(calls).to.include(`install ${signer}@2.0.0 stopped`);
    expect(status.stoppedValidators).to.deep.equal([signer]);
    // Nothing is removed and this node's settings stay
    expect(calls.some((c) => c.startsWith("remove"))).to.equal(false);
    const mainDb = db.readMainDbRaw();
    expect(mainDb["dappnode-web-name"]).to.equal("this node");
    expect(mainDb["execution-client-mainnet"]).to.equal("geth.dnp.dappnode.eth");
    expect(mainDb["auto-update-settings"]).to.deep.equal({
      "my-packages": { enabled: true },
      [app]: { enabled: true }
    });
    expect(JSON.parse(fs.readFileSync(params.ADMIN_PASSWORDS_JSON_FILE, "utf8"))).to.have.property("newadmin");
    // This node uses geth for mainnet: the restored client loses its staker role
    expect(status.warnings.some((w) => w.includes("without its staker role"))).to.equal(true);
    expect(installs.find((s) => s.environment?.[app])?.networks).to.equal(undefined);
  });

  it("merges the backup's staker selection into a node that has none", async () => {
    const { deps, calls, installs } = fakeNode([]);
    await startRestore({ filePath: backupFile, password, mode: "merge", confirmValidatorsOff: true, deps });
    await waitForRestoreJob();

    const status = getRestoreStatus();
    expect(status.status, JSON.stringify(status.steps)).to.equal("done");
    expect(status.steps.map((s) => s.id)).to.not.include("dappmanager-settings");
    // No selection on this node is not a conflict: the client keeps its staker network
    expect(status.warnings.some((w) => w.includes("without its staker role"))).to.equal(false);
    const appSettings = installs.find((s) => s.environment?.[app]);
    expect(appSettings?.networks?.serviceNetworks?.[app]).to.have.property("mainnet_network");
    expect(db.readMainDbRaw()[EXECUTION_KEY]).to.equal(app);
    expect(calls).to.include("apply-staker-selections");
  });

  it("does not select a staker client whose package could not be restored", async () => {
    const { deps, calls } = fakeNode([]);
    const installPackage = deps.installPackage;
    deps.installPackage = async (args) => {
      if (args.dnpName === app) throw Error("release not found");
      await installPackage(args);
    };
    await startRestore({ filePath: backupFile, password, mode: "clone", confirmValidatorsOff: true, deps });
    await waitForRestoreJob();

    const status = getRestoreStatus();
    expect(status.status).to.equal("failed");
    expect(status.steps.find((s) => s.id === `package:${app}`)?.error).to.equal("release not found");
    expect(status.steps.find((s) => s.id === "staker-selections")?.status).to.equal("done");
    expect(db.readMainDbRaw()[EXECUTION_KEY]).to.equal(undefined);
    expect(calls).to.not.include("apply-staker-selections");
  });

  describe("execution and consensus clients that the staker config does not select", () => {
    let stakerBackupFile: string;

    before(async () => {
      stakerBackupFile = await createStakerBackupFile();
    });

    it("restores them with their data but does not start them", async () => {
      const { deps, calls } = fakeNode([]);
      await startRestore({ filePath: stakerBackupFile, password, mode: "clone", confirmValidatorsOff: true, deps });
      await waitForRestoreJob();

      const status = getRestoreStatus();
      expect(status.status, JSON.stringify(status.steps)).to.equal("done");
      expect(calls).to.include(`install ${nethermind}@1.0.0 stopped`);
      expect(calls).to.include(`put DAppNodePackage-${nethermind} /data DATA-OF-DAppNodePackage-${nethermind}`);
      expect(calls).to.not.include(`start ${nethermind}`);
      // The selected client, and a client of a network with no staker config, start
      expect(calls).to.include(`start ${geth}`);
      expect(calls).to.include(`start ${hoodiGeth}`);
      // Not a validator waiting for the user, and nothing holds it stopped
      expect(status.stoppedValidators).to.deep.equal([]);
      expect(db.fullBackupRestoreHeldStopped.get()).to.deep.equal([]);
      expect(db.readMainDbRaw()[EXECUTION_KEY]).to.equal(geth);
    });

    it("follows this node's own selection when merging", async () => {
      db.writeMainDbKeysRaw({ [EXECUTION_KEY]: nethermind });
      const { deps, calls } = fakeNode([installedPkg(nethermind, "1.0.0")]);
      await startRestore({ filePath: stakerBackupFile, password, mode: "merge", confirmValidatorsOff: true, deps });
      await waitForRestoreJob();

      expect(getRestoreStatus().status).to.equal("done");
      // This node stakes with nethermind: the backup's geth is the unselected one
      expect(calls).to.include(`install ${geth}@1.0.0 stopped`);
      expect(calls).to.not.include(`start ${geth}`);
      expect(calls).to.include(`apply ${nethermind}`);
      expect(db.readMainDbRaw()[EXECUTION_KEY]).to.equal(nethermind);
    });

    it("leaves one that already runs on this node running, unless a clone recorded it stopped", async () => {
      const running = installedPkg(nethermind, "1.0.0");
      // Without the recorded state only the staker config tells it was stopped
      const old = await restoreCalls(await withoutRunningServices(stakerBackupFile), "clone", [running]);
      // Stopped only while its data is replaced
      expect(old).to.include(`apply ${nethermind} stopped`);
      expect(old).to.include(`start ${nethermind}`);

      // A clone follows the backed-up node, where it was stopped
      const cloned = await restoreCalls(stakerBackupFile, "clone", [running]);
      expect(cloned).to.include(`put DAppNodePackage-${nethermind} /data DATA-OF-DAppNodePackage-${nethermind}`);
      expect(cloned.some((c) => c.startsWith(`start ${nethermind}`))).to.equal(false);
    });

    it("starts one the user ran by hand on the old node only when cloning with the recorded state", async () => {
      const handRun = await createStakerBackupFile([]);
      const startsNethermind = (calls: string[]): boolean => calls.some((c) => c.startsWith(`start ${nethermind}`));

      expect(startsNethermind(await restoreCalls(handRun, "clone"))).to.equal(true);
      // Merge and a backup without the recorded state infer it from the staker config
      expect(startsNethermind(await restoreCalls(handRun, "merge"))).to.equal(false);
      const old = await restoreCalls(await withoutRunningServices(handRun), "clone");
      expect(old).to.include(`install ${nethermind}@1.0.0 stopped`);
      expect(startsNethermind(old)).to.equal(false);
      expect(old).to.include(`start ${geth}`);
    });
  });

  describe("services that were running when the backup was made", () => {
    let stoppedAppBackup: string;
    let multiServiceBackup: string;

    before(async () => {
      stoppedAppBackup = await createBackupFile(false);
      multiServiceBackup = await createMultiServiceBackupFile();
    });

    it("restores a package that was stopped with its data, and leaves it stopped", async () => {
      const calls = await restoreCalls(stoppedAppBackup, "clone");
      expect(calls).to.include(`install ${app}@1.0.0 stopped`);
      expect(calls).to.include(`put DAppNodePackage-${app} /data DATA-OF-DAppNodePackage-${app}`);
      expect(calls.some((c) => c.startsWith(`start ${app}`))).to.equal(false);
      // It is the selected execution client: held, so the staker daemon that
      // applies the restored selection does not start it
      expect(calls).to.include("apply-staker-selections");
      expect(db.readMainDbRaw()[EXECUTION_KEY]).to.equal(app);
      expect(db.fullBackupRestoreHeldStopped.get()).to.have.members([app, signer]);
      expect(getRestoreStatus().stoppedValidators).to.deep.equal([signer]);
    });

    it("starts a package as a whole when only some of its services were running", async () => {
      const calls = await restoreCalls(multiServiceBackup, "clone");
      // `worker` may be a service that runs once and exits
      const put = calls.indexOf(`put DAppNodePackage-${multi} /data DATA-OF-DAppNodePackage-api.${multi}`);
      expect(calls.indexOf(`install ${multi}@1.0.0 stopped`)).to.be.within(0, put - 1);
      expect(calls.indexOf(`start ${multi}`)).to.be.greaterThan(put);
      expect(calls).to.include(`install ${multiStateless}@1.0.0`);
      expect(db.fullBackupRestoreHeldStopped.get()).to.deep.equal([]);
    });

    it("starts every package of a backup made before they were recorded", async () => {
      const calls = await restoreCalls(await withoutRunningServices(stoppedAppBackup), "clone");
      const put = calls.indexOf(`put DAppNodePackage-${app} /data DATA-OF-DAppNodePackage-${app}`);
      expect(calls.indexOf(`start ${app}`)).to.be.greaterThan(put);
      expect(calls).to.not.include(`start ${signer}`);
      expect(db.fullBackupRestoreHeldStopped.get()).to.deep.equal([signer]);

      const multiCalls = await restoreCalls(await withoutRunningServices(multiServiceBackup), "clone");
      expect(multiCalls).to.include(`start ${multi}`);
      expect(multiCalls).to.include(`install ${multiStateless}@1.0.0`);
    });

    it("never stops a package that runs on this node when merging", async () => {
      const merged = await restoreCalls(stoppedAppBackup, "merge", [installedPkg(app, "1.0.0")]);
      expect(merged).to.include(`apply ${app}`);
      expect(merged.some((c) => c.startsWith("stop "))).to.equal(false);
      expect(db.fullBackupRestoreHeldStopped.get()).to.not.include(app);

      // A clone follows the backup
      const cloned = await restoreCalls(stoppedAppBackup, "clone", [installedPkg(app, "1.0.0")]);
      expect(cloned).to.include(`apply ${app} stopped`);
      expect(cloned).to.include(`put DAppNodePackage-${app} /data DATA-OF-DAppNodePackage-${app}`);
      expect(cloned.some((c) => c.startsWith(`start ${app}`))).to.equal(false);
    });

    it("decides from the state the restore started from when a step runs again", async () => {
      await restoreCalls(stoppedAppBackup, "merge", [installedPkg(app, "1.0.0")]);
      expect(getRestoreStatus()).to.not.have.property("runningHere");
      const job = JSON.parse(fs.readFileSync(path.join(getRestoreDir(), "job.json"), "utf8"));
      expect(job.runningHere[app]).to.deep.equal([app]);

      // The merge was interrupted after its step had recreated the running package stopped
      await extractBackup(stoppedAppBackup, password, path.join(getRestoreDir(), "extracted"));
      const plan: FullBackupRestorePackagePlan = {
        dnpName: app,
        action: "apply-settings",
        backupVersion: "1.0.0",
        installedVersion: "1.0.0",
        isCore: false,
        restoreData: false,
        validator: false
      };
      fs.writeFileSync(
        path.join(getRestoreDir(), "job.json"),
        JSON.stringify({
          ...job,
          status: "running",
          packagePlans: [plan],
          steps: [
            ...["extract", "snapshot", "pause-auto-updates"].map((id) => ({ id, title: id, status: "done" })),
            { id: `package:${app}`, title: "x", status: "running" }
          ]
        })
      );
      const { deps, calls } = fakeNode([installedPkg(app, "1.0.0", false)]);
      resumeRestoreIfInterrupted(deps);
      await waitForRestoreJob();
      expect(getRestoreStatus().status).to.equal("done");
      expect(calls).to.include(`apply ${app}`);
    });
  });

  it("starts a package that the update leaves stopped, as after an interrupted update", async () => {
    const { deps, calls } = fakeNode([installedPkg(multiStateless, "0.9.0", false)]);
    deps.installPackage = async ({ dnpName, version }) => {
      calls.push(`install ${dnpName}@${version}`);
    };
    db.clearMainDb();
    fs.rmSync(getRestoreDir(), { recursive: true, force: true });
    const filePath = await createMultiServiceBackupFile();
    await startRestore({ filePath, password, mode: "clone", confirmValidatorsOff: true, deps });
    await waitForRestoreJob();
    expect(calls).to.include.members([`install ${multiStateless}@1.0.0`, `start ${multiStateless}`]);
  });

  it("does not select other clients while the staker configuration is being changed", async () => {
    const { deps, calls } = fakeNode([]);
    const onChangeEnd = flagStakerConfigChange(Network.Gnosis);
    await startRestore({ filePath: backupFile, password, mode: "clone", confirmValidatorsOff: true, deps });
    await waitForRestoreJob();
    onChangeEnd();
    const step = getRestoreStatus().steps?.find(({ id }) => id === "staker-selections");
    expect(step?.error).to.include("The staker configuration of gnosis is being changed");
    expect(calls).to.not.include("apply-staker-selections");
    expect(db.readMainDbRaw()[EXECUTION_KEY]).to.not.equal(app);
  });

  it("decides itself which packages to start", async () => {
    const other = "other.dnp.dappnode.eth";
    const { deps } = fakeNode([installedPkg(app, "1.0.0"), installedPkg(other, "1.0.0", false)]);
    for (const dnpName of [app, other])
      db.pendingStarts.set(dnpName, { services: [dnpName], reason: "switch", newClient: nethermind });
    await startRestore({ filePath: backupFile, password, mode: "merge", confirmValidatorsOff: true, deps });
    await waitForRestoreJob();

    // The other one is not part of the restore
    expect(db.pendingStarts.get(app)).to.equal(undefined);
    expect(db.pendingStarts.get(other)).to.not.equal(undefined);
  });

  it("removes packages that are not in the backup when cloning", async () => {
    const { deps, calls } = fakeNode([installedPkg("extra.dnp.dappnode.eth", "1.0.0")]);
    await startRestore({ filePath: backupFile, password, mode: "clone", confirmValidatorsOff: true, deps });
    await waitForRestoreJob();
    expect(calls).to.include("remove extra.dnp.dappnode.eth");
    expect(calls.indexOf("remove extra.dnp.dappnode.eth")).to.be.lessThan(
      calls.indexOf(`install ${app}@1.0.0 stopped`)
    );
  });

  it("requires confirming that the old node is off for validator packages", async () => {
    const { deps, calls } = fakeNode([]);
    await expectRejects(
      startRestore({ filePath: backupFile, password, mode: "clone", confirmValidatorsOff: false, deps }),
      /validator keys/
    );
    expect(calls).to.deep.equal([]);
    expect(getRestoreStatus().status).to.equal("idle");
    expect(fs.existsSync(path.join(getRestoreDir(), "extracted"))).to.equal(false);
  });

  it("removes the decrypted backup when the restore cannot be planned", async () => {
    const { deps } = fakeNode([]);
    deps.listPackages = async () => {
      throw Error("docker is not responding");
    };
    await expectRejects(
      startRestore({ filePath: backupFile, password, mode: "clone", confirmValidatorsOff: true, deps }),
      /docker is not responding/
    );
    expect(fs.existsSync(path.join(getRestoreDir(), "extracted"))).to.equal(false);
    expect(getRestoreStatus().status).to.equal("idle");
  });

  it("rejects a second restore requested while the first one is extracting", async () => {
    const { deps, calls } = fakeNode([]);
    const args = { filePath: backupFile, password, mode: "clone" as const, confirmValidatorsOff: true, deps };
    const first = startRestore(args);
    await expectRejects(startRestore(args), /already running/);
    await first;
    await waitForRestoreJob();

    const status = getRestoreStatus();
    expect(status.status, JSON.stringify(status.steps)).to.equal("done");
    expect(calls.filter((c) => c === "snapshot")).to.have.length(1);
  });

  it("does not create a backup while a restore runs", async () => {
    const { deps } = fakeNode([]);
    const restore = startRestore({
      filePath: backupFile,
      password,
      mode: "clone",
      confirmValidatorsOff: true,
      deps
    });
    // While it extracts, and once its steps run
    await expectRejects(createFullBackup({ password }), /A restore is running/);
    await restore;
    await expectRejects(createFullBackup({ password }), /A restore is running/);
    await waitForRestoreJob();
    expect(getRestoreStatus().status).to.equal("done");
  });

  it("does not start a restore while a backup is created", async () => {
    const { deps, calls } = fakeNode([]);
    let finishBackup = (): void => undefined;
    const finished = new Promise<void>((resolve) => (finishBackup = resolve));
    const backup = createFullBackup({
      password,
      encryptOptions: fast,
      deps: {
        listPackages: async () => {
          await finished;
          return [];
        },
        getHttpsMappings: async () => []
      } as unknown as FullBackupDeps
    });
    const args = { filePath: backupFile, password, mode: "clone" as const, confirmValidatorsOff: true, deps };
    await expectRejects(startRestore(args), /A backup is being created/);
    expect(calls).to.deep.equal([]);
    expect(getRestoreStatus().status).to.equal("idle");

    finishBackup();
    await backup;
    fs.rmSync(params.FULL_BACKUP_DIR, { recursive: true, force: true });
    await startRestore(args);
    await waitForRestoreJob();
    expect(getRestoreStatus().status).to.equal("done");
  });

  it("rejects a wrong password before changing anything", async () => {
    const { deps, calls } = fakeNode([]);
    await expectRejects(
      startRestore({
        filePath: backupFile,
        password: "wrong password!!",
        mode: "clone",
        confirmValidatorsOff: true,
        deps
      }),
      /Wrong password/
    );
    expect(calls).to.deep.equal([]);
    expect(fs.existsSync(path.join(getRestoreDir(), "extracted"))).to.equal(false);
  });

  it("aborts a restore interrupted before its safety snapshot", async () => {
    fs.mkdirSync(getRestoreDir(), { recursive: true });
    fs.writeFileSync(
      path.join(getRestoreDir(), "job.json"),
      JSON.stringify({
        status: "running",
        mode: "clone",
        steps: [
          { id: "extract", title: "x", status: "done" },
          { id: "snapshot", title: "x", status: "running" },
          { id: "finish", title: "x", status: "pending" }
        ],
        warnings: [],
        stoppedValidators: []
      })
    );
    const { deps, calls } = fakeNode([]);
    resumeRestoreIfInterrupted(deps);
    await waitForRestoreJob();
    const status = getRestoreStatus();
    expect(status.status).to.equal("failed");
    expect(status.steps[1].error).to.include("before anything was changed");
    expect(calls).to.deep.equal([]);
  });

  it("resumes with the stored plan when packages were installed before the interruption", async () => {
    fs.mkdirSync(getRestoreDir(), { recursive: true });
    await extractBackup(backupFile, password, path.join(getRestoreDir(), "extracted"));
    const plan = (dnpName: string, version: string, validator: boolean): FullBackupRestorePackagePlan => ({
      dnpName,
      action: "install",
      backupVersion: version,
      installedVersion: null,
      isCore: false,
      restoreData: true,
      validator
    });
    const stepIds = ["extract", "snapshot", "pause-auto-updates", "dappmanager-settings", `package:${app}`];
    fs.writeFileSync(
      path.join(getRestoreDir(), "job.json"),
      JSON.stringify({
        status: "running",
        mode: "clone",
        packagePlans: [plan(app, "1.0.0", false), plan(signer, "2.0.0", true)],
        previousAutoUpdateSettings: {},
        steps: [
          ...stepIds.map((id) => ({ id, title: id, status: id === `package:${app}` ? "running" : "done" })),
          { id: `package:${signer}`, title: "x", status: "pending" },
          { id: "finish", title: "x", status: "pending" }
        ],
        warnings: [],
        stoppedValidators: []
      })
    );
    // Both were created stopped, and dappmanager restarted before their data was written
    const { deps, calls } = fakeNode([installedPkg(app, "1.0.0", false), installedPkg(signer, "2.0.0", false)]);
    resumeRestoreIfInterrupted(deps);
    await waitForRestoreJob();

    const status = getRestoreStatus();
    expect(status.status, JSON.stringify(status.steps)).to.equal("done");
    expect(calls.filter((c) => c !== "clear-progress")).to.deep.equal([
      `install ${app}@1.0.0 stopped`,
      `put DAppNodePackage-${app} /data DATA-OF-DAppNodePackage-${app}`,
      `start ${app}`,
      `install ${signer}@2.0.0 stopped`,
      `put DAppNodePackage-${signer} /data DATA-OF-DAppNodePackage-${signer}`
    ]);
    expect(status.stoppedValidators).to.deep.equal([signer]);
    expect(db.fullBackupRestoreHeldStopped.get()).to.deep.equal([signer]);
  });

  it("creates the missing parent folders of a backup path before extracting into it", async () => {
    const tarFile = path.join(outDir, "secret_ed25519.tar");
    await writeItemTar(tarFile, { uid: 1000, gid: 1001 });
    const existing = new Set(["/", "/data"]);
    const puts: { dirPath: string; entries: string[] }[] = [];
    const deps: Pick<RestoreDeps, "pathExists" | "putArchive"> = {
      pathExists: async (_containerName, containerPath) => existing.has(containerPath),
      putArchive: async (_containerName, dirPath, data) => {
        puts.push({ dirPath, entries: await listTarEntries(data as Buffer) });
      }
    };

    await ensureContainerDir(deps, "DAppNodePackage-polkadot", "/data/chains/polkadot/network", tarFile);
    expect(puts).to.deep.equal([
      {
        dirPath: "/data",
        entries: [
          "directory chains 755 1000:1001",
          "directory chains/polkadot 755 1000:1001",
          "directory chains/polkadot/network 755 1000:1001"
        ]
      }
    ]);

    // Nothing to create when the folder exists
    await ensureContainerDir(deps, "DAppNodePackage-polkadot", "/data", tarFile);
    expect(puts).to.have.length(1);
  });

  it("orders removals, then system packages, then dependencies before dependants", () => {
    const plan = (dnpName: string, action: FullBackupRestorePackagePlan["action"], isCore = false) =>
      ({ dnpName, action, isCore }) as FullBackupRestorePackagePlan;
    const ordered = orderPackageSteps(
      [
        plan("a", "install"),
        plan("b", "install"),
        plan("core-x", "update", true),
        plan("old", "remove"),
        plan("s", "skip")
      ],
      (name) => (name === "a" ? ["b"] : [])
    );
    expect(ordered.map((p) => p.dnpName)).to.deep.equal(["old", "core-x", "b", "a"]);
  });

  it("only rewrites prefixed global envs that this node defines", () => {
    const settings = withCurrentGlobalEnvs(
      { environment: { svc: { _DAPPNODE_GLOBAL_DOMAIN: "old", _DAPPNODE_GLOBAL_UNKNOWN: "keep", OTHER: "x" } } },
      { _DAPPNODE_GLOBAL_DOMAIN: "new", OTHER: "ignored" }
    );
    expect(settings.environment?.svc).to.deep.equal({
      _DAPPNODE_GLOBAL_DOMAIN: "new",
      _DAPPNODE_GLOBAL_UNKNOWN: "keep",
      OTHER: "x"
    });
  });
});
