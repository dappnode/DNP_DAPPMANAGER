import fs from "fs";
import path from "path";
import { pipeline } from "stream/promises";
import tar from "tar-stream";
import * as db from "@dappnode/db";
import { params } from "@dappnode/params";
import { logs } from "@dappnode/logger";
import {
  FullBackupHttpsMappings,
  FullBackupManifest,
  FullBackupPackageEntry,
  FullBackupRestoreMode,
  FullBackupRestorePackagePlan,
  FullBackupRestoreStatus,
  FullBackupRestoreStep,
  InstalledPackageData,
  Manifest,
  UserSettings
} from "@dappnode/types";
import { mainDbIncludedKeys, cacheDbIncludedKeys, nexusDbIncludedKeys, pickKeys } from "./dbKeys.js";
import { planRestore } from "./plan.js";
import { isSelectedStakerClient, isUnselectedStakerClient } from "./stakerClients.js";
import { activeServices } from "./packageStop.js";
import { extractBackup, extractedFilePath, readExtractedJson } from "./read.js";
import { validateBackupPassword } from "./create.js";
import {
  BrainClient,
  findWeb3signerItems,
  importKeysThroughBrain,
  interchangePubkeys,
  isInterchange,
  readBackedUpKeys,
  shortPubkey,
  someOf,
  stoppedKeyServices
} from "./web3signer.js";

const AUTO_UPDATE_SETTINGS_KEY = "auto-update-settings";

/** External effects of a restore, injectable for tests */
export interface RestoreDeps {
  listPackages: () => Promise<InstalledPackageData[]>;
  /**
   * packageInstall of one package at an exact version with its user settings.
   * `origin` is the IPFS hash it was installed from, if any, to fall back to
   * when the version is no longer in the registry
   */
  installPackage: (args: {
    dnpName: string;
    version: string;
    origin?: string;
    userSettings: UserSettings;
    /** false: create the containers but do not start them */
    start: boolean;
  }) => Promise<void>;
  /** Rewrite an installed package's compose with these settings and recreate it */
  applySettings: (args: {
    dnpName: string;
    isCore: boolean;
    userSettings: UserSettings;
    /** false: recreate the containers stopped */
    start: boolean;
  }) => Promise<void>;
  /** Start all containers of a package, in compose order */
  startPackage: (dnpName: string) => Promise<void>;
  removePackage: (dnpName: string) => Promise<void>;
  /** Whether a path exists inside a container, running or not */
  pathExists: (containerName: string, containerPath: string) => Promise<boolean>;
  /**
   * Extract a tar, given as a file path or as its content, into a folder of
   * a container, running or not. The folder must exist
   */
  putArchive: (containerName: string, dirPath: string, tar: string | Buffer) => Promise<void>;
  stopContainer: (containerName: string) => Promise<void>;
  getHttpsMappings: () => Promise<FullBackupHttpsMappings>;
  addHttpsMapping: (mapping: FullBackupHttpsMappings[number]) => Promise<void>;
  /** Encrypted backup of this node, returns its path */
  writeSafetySnapshot: (password: string) => Promise<string>;
  /** Current values of the global envs, prefixed with _DAPPNODE_GLOBAL_ */
  getGlobalEnvs: () => Record<string, unknown>;
  refreshGlobalEnvFile: () => void;
  /**
   * Apply the staker selections in the DB as the staker daemon does: connect
   * the selected clients and update the packages that use them
   */
  applyStakerSelections: () => Promise<void>;
  progress: (dnpName: string, message: string) => void;
  /** Staking Brain of a Web3Signer package */
  brainClient: (dnpName: string) => BrainClient;
  /** Resolves once the brain answers, right after the package was installed */
  waitForBrain: (client: BrainClient) => Promise<void>;
  /** Remove every `progress` message from the UI */
  clearProgress: () => void;
}

interface RestoreJob extends FullBackupRestoreStatus {
  status: "running" | "done" | "failed";
  mode: FullBackupRestoreMode;
  /**
   * What each package step does, decided when the restore started. The steps
   * never plan again from the node's state: after a restart mid-step the
   * package is already installed, stopped and still without its data
   */
  packagePlans: FullBackupRestorePackagePlan[];
  /** Auto-update settings before the restore paused them */
  previousAutoUpdateSettings: unknown;
  /**
   * Services of each package that ran on this node when the restore started.
   * A step that runs again after a restart has stopped them itself.
   * Absent in jobs started before it was recorded
   */
  runningHere?: Record<string, string[]>;
}

export function getRestoreDir(): string {
  return path.join(params.DNCORE_DIR, "full-backup-restore");
}
const jobPath = (): string => path.join(getRestoreDir(), "job.json");
const extractDir = (): string => path.join(getRestoreDir(), "extracted");

let runningJob: Promise<void> | null = null;
/** startRestore is extracting a backup and has not registered its job yet */
let starting = false;

function readJob(): RestoreJob | null {
  try {
    return JSON.parse(fs.readFileSync(jobPath(), "utf8"));
  } catch {
    return null;
  }
}

function saveJob(job: RestoreJob): void {
  fs.mkdirSync(getRestoreDir(), { recursive: true, mode: 0o700 });
  const tmp = `${jobPath()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(job, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, jobPath());
}

export function getRestoreStatus(): FullBackupRestoreStatus {
  const job = readJob();
  if (!job) return { status: "idle", steps: [], warnings: [], stoppedValidators: [] };
  const { previousAutoUpdateSettings: _omit, packagePlans: _plans, runningHere: _running, ...status } = job;
  return status;
}

/** Resolves when the restore running in this process finishes. For tests */
export async function waitForRestoreJob(): Promise<void> {
  await runningJob;
}

export function isRestoreRunning(): boolean {
  return runningJob !== null || starting || readJob()?.status === "running";
}

/** Decrypted backup content must not stay on disk once the job ends */
function cleanupExtracted(): void {
  fs.rmSync(extractDir(), { recursive: true, force: true });
}

// Package order
// =============

function readPackageManifest(dir: string, pkg: FullBackupPackageEntry): Manifest | null {
  return readExtractedJson<Manifest | null>(dir, pkg.files.manifest, null);
}

/**
 * Removals first, then system packages, then the rest with dependencies
 * before dependants, so that packageInstall does not pull a dependency at
 * its latest version before its own restore step installs the backup's one
 */
export function orderPackageSteps(
  plans: FullBackupRestorePackagePlan[],
  dependenciesOf: (dnpName: string) => string[]
): FullBackupRestorePackagePlan[] {
  const active = plans.filter((p) => p.action !== "skip");
  const byName = new Map(active.map((p) => [p.dnpName, p]));
  const ordered: FullBackupRestorePackagePlan[] = [];
  const visited = new Set<string>();

  const visit = (plan: FullBackupRestorePackagePlan, stack: Set<string>): void => {
    if (visited.has(plan.dnpName) || stack.has(plan.dnpName)) return;
    stack.add(plan.dnpName);
    for (const dep of dependenciesOf(plan.dnpName)) {
      const depPlan = byName.get(dep);
      if (depPlan && depPlan.action !== "remove") visit(depPlan, stack);
    }
    stack.delete(plan.dnpName);
    visited.add(plan.dnpName);
    ordered.push(plan);
  };

  const groups = [
    active.filter((p) => p.action === "remove"),
    active.filter((p) => p.action !== "remove" && p.isCore),
    active.filter((p) => p.action !== "remove" && !p.isCore)
  ];
  for (const group of groups) {
    for (const plan of [...group].sort((a, b) => a.dnpName.localeCompare(b.dnpName))) visit(plan, new Set());
  }
  return ordered;
}

// Settings
// ========

/**
 * Package composes keep the global env values injected at install time.
 * Replace them with this node's current values, so a clone does not bring
 * back the old machine's IP or domain, and merge keeps this node's
 */
export function withCurrentGlobalEnvs(userSettings: UserSettings, globalEnvs: Record<string, unknown>): UserSettings {
  if (!userSettings.environment) return userSettings;
  const environment: NonNullable<UserSettings["environment"]> = {};
  for (const [service, envs] of Object.entries(userSettings.environment)) {
    environment[service] = { ...envs };
    for (const key of Object.keys(envs)) {
      const value = globalEnvs[key];
      if (key.startsWith(params.GLOBAL_ENVS_PREFIX) && value !== undefined && value !== null) {
        environment[service][key] = String(value);
      }
    }
  }
  return { ...userSettings, environment };
}

const stakerKeys = Object.entries(mainDbIncludedKeys)
  .filter(([, category]) => category === "staker")
  .map(([key]) => key);

function isEmptySelection(value: unknown): boolean {
  return value === undefined || value === null || value === false || value === "";
}

/** Add or remove a package from the ones nothing but this restore or the user may start */
function holdStopped(dnpName: string, held: boolean): void {
  const others = db.fullBackupRestoreHeldStopped.get().filter((name) => name !== dnpName);
  db.fullBackupRestoreHeldStopped.set(held ? [...others, dnpName] : others);
}

// Package data
// ============

/** Owner of the first entry of a tar: the file or folder a backup item holds */
async function readTarOwner(tarFile: string): Promise<{ uid: number; gid: number }> {
  const extract = tar.extract();
  const done = new Error("first entry read");
  let owner = { uid: 0, gid: 0 };
  extract.on("entry", (header, stream) => {
    owner = { uid: header.uid ?? 0, gid: header.gid ?? 0 };
    stream.resume();
    // Stop reading: the rest of the tar is not needed
    extract.destroy(done);
  });
  try {
    await pipeline(fs.createReadStream(tarFile), extract);
  } catch (e) {
    if (e !== done) throw e;
  }
  return owner;
}

/** Tar of nested folders: ["a", "b"] holds the entries a and a/b */
async function packDirectories(names: string[], owner: { uid: number; gid: number }): Promise<Buffer> {
  const pack = tar.pack();
  for (let depth = 1; depth <= names.length; depth++) {
    pack.entry({ name: names.slice(0, depth).join("/"), type: "directory", mode: 0o755, ...owner });
  }
  pack.finalize();
  const chunks: Buffer[] = [];
  for await (const chunk of pack) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/**
 * Create `dirPath` inside a container if it is missing. The docker archive
 * API only extracts into an existing folder, and a package installed stopped
 * has not run the entrypoint that normally creates its data folders. `exec
 * mkdir` needs a running container, so the missing folders are extracted
 * into the nearest existing one, owned by the owner of the item to restore
 * (the package's own user) with mode 755.
 */
export async function ensureContainerDir(
  deps: Pick<RestoreDeps, "pathExists" | "putArchive">,
  containerName: string,
  dirPath: string,
  itemTarFile: string
): Promise<void> {
  const missing: string[] = [];
  let existing = path.posix.normalize(dirPath);
  while (!(await deps.pathExists(containerName, existing))) {
    const parent = path.posix.dirname(existing);
    if (parent === existing) break;
    missing.unshift(path.posix.basename(existing));
    existing = parent;
  }
  if (missing.length === 0) return;
  const owner = await readTarOwner(itemTarFile);
  await deps.putArchive(containerName, existing, await packDirectories(missing, owner));
}

// Job
// ===

function step(id: string, title: string): FullBackupRestoreStep {
  return { id, title, status: "pending" };
}

const actionTitles: Record<string, string> = {
  install: "Install",
  update: "Update",
  "apply-settings": "Configure",
  "keep-newer": "Configure",
  remove: "Remove"
};

/**
 * Validate the password and the whole file, then start the restore in the
 * background. Throws before changing anything if the password is wrong, the
 * file is corrupted, or a restore is already running.
 */
export async function startRestore({
  filePath,
  password,
  mode,
  restoreDataFor,
  confirmValidatorsOff,
  deps
}: {
  filePath: string;
  password: string;
  mode: FullBackupRestoreMode;
  /** Restore packages only: packages whose data the user selected, see planRestore */
  restoreDataFor?: string[];
  confirmValidatorsOff: boolean;
  deps: RestoreDeps;
}): Promise<void> {
  validateBackupPassword(password);
  if (mode !== "merge" && mode !== "clone") throw Error(`Unknown restore mode ${mode}`);
  if (
    restoreDataFor !== undefined &&
    !(Array.isArray(restoreDataFor) && restoreDataFor.every((n) => typeof n === "string"))
  ) {
    throw Error("restoreDataFor must be a list of package names");
  }
  if (isRestoreRunning()) throw Error("A restore is already running");

  // Claimed before the first await: a second request arriving while this one
  // extracts would wipe the folder both extract into
  starting = true;
  try {
    const job = await prepareJob({ filePath, password, mode, restoreDataFor, confirmValidatorsOff, deps });
    runningJob = runJob(job, deps, password).finally(() => {
      runningJob = null;
    });
  } catch (e) {
    // No job is left to remove the decrypted backup when it ends
    cleanupExtracted();
    throw e;
  } finally {
    starting = false;
  }
}

/** Extract the backup, plan the restore and save it as the running job */
async function prepareJob({
  filePath,
  password,
  mode,
  restoreDataFor,
  confirmValidatorsOff,
  deps
}: {
  filePath: string;
  password: string;
  mode: FullBackupRestoreMode;
  /** Restore packages only: packages whose data the user selected, see planRestore */
  restoreDataFor?: string[];
  confirmValidatorsOff: boolean;
  deps: RestoreDeps;
}): Promise<RestoreJob> {
  cleanupExtracted();
  fs.mkdirSync(getRestoreDir(), { recursive: true, mode: 0o700 });
  const manifest = await extractBackup(filePath, password, extractDir());

  const packages = await deps.listPackages();
  const installed = packages.map((p) => ({
    dnpName: p.dnpName,
    version: p.version,
    isCore: p.isCore
  }));
  const plan = planRestore({ manifest, installed, mode, restoreDataFor });
  if (!confirmValidatorsOff && plan.packages.some((p) => p.validator && p.action !== "skip" && p.action !== "remove")) {
    throw Error("This backup contains validator keys: confirm that the old node is switched off");
  }

  const manifests = new Map(manifest.packages.map((p) => [p.dnpName, readPackageManifest(extractDir(), p)]));
  const packageSteps = orderPackageSteps(plan.packages, (dnpName) =>
    Object.keys(manifests.get(dnpName)?.dependencies ?? {})
  );

  const job: RestoreJob = {
    status: "running",
    mode,
    startedAt: new Date().toISOString(),
    warnings: [...plan.warnings],
    stoppedValidators: [],
    packagePlans: packageSteps,
    previousAutoUpdateSettings: db.readMainDbRaw()[AUTO_UPDATE_SETTINGS_KEY] ?? {},
    runningHere: Object.fromEntries(packages.map((p) => [p.dnpName, activeServices(p)])),
    steps: [
      { id: "extract", title: "Decrypt and verify backup", status: "done" },
      step("snapshot", "Back up this node first"),
      step("pause-auto-updates", "Pause auto-updates"),
      ...(mode === "clone" ? [step("dappmanager-settings", "Restore dappmanager settings and identity")] : []),
      ...packageSteps.map((p) => step(`package:${p.dnpName}`, `${actionTitles[p.action]} ${p.dnpName}`)),
      // After the packages: the staker daemon unselects a client that is not installed
      step("staker-selections", "Restore staker selections"),
      step("https-mappings", "Restore HTTPS mappings"),
      step("finish", "Resume auto-updates"),
      // Last: afterwards this session may need to log in with the old password
      ...(mode === "clone" ? [step("admin-login", "Restore admin login")] : [])
    ]
  };
  saveJob(job);
  return job;
}

/**
 * Continue a restore interrupted by a dappmanager restart. The password is
 * never stored, so a restore interrupted before its safety snapshot is
 * aborted: nothing on the node had been changed yet.
 */
export function resumeRestoreIfInterrupted(deps: RestoreDeps): void {
  const job = readJob();
  if (!job || job.status !== "running" || runningJob) return;
  const snapshot = job.steps.find((s) => s.id === "snapshot");
  if (snapshot?.status !== "done") {
    if (snapshot) Object.assign(snapshot, { status: "failed", error: "Interrupted before anything was changed" });
    job.status = "failed";
    job.finishedAt = new Date().toISOString();
    saveJob(job);
    cleanupExtracted();
    return;
  }
  logs.info("Resuming interrupted full backup restore");
  runningJob = runJob(job, deps, null).finally(() => {
    runningJob = null;
  });
}

async function runJob(job: RestoreJob, deps: RestoreDeps, password: string | null): Promise<void> {
  const manifest = readExtractedJson<FullBackupManifest | null>(extractDir(), "backup-manifest.json", null);
  try {
    if (!manifest) throw Error("Extracted backup is missing, upload the file again");
    const context = new RestoreContext(job, deps, manifest, password);

    for (const current of job.steps) {
      if (current.status === "done" || current.status === "skipped") continue;
      current.status = "running";
      delete current.error;
      saveJob(job);
      deps.progress(current.id.replace(/^package:/, ""), current.title);
      try {
        await context.run(current);
        current.status = "done";
      } catch (e) {
        current.status = "failed";
        current.error = e.message;
        logs.error(`Full backup restore step ${current.id} failed`, e);
        // Without a snapshot or the dappmanager settings nothing else is safe to do
        if (current.id === "snapshot" || current.id === "dappmanager-settings") {
          job.steps.filter((s) => s.status === "pending").forEach((s) => (s.status = "skipped"));
          if (current.id === "dappmanager-settings") await context.resumeAutoUpdates();
          throw e;
        }
      }
      saveJob(job);
    }
    job.status = job.steps.some((s) => s.status === "failed") ? "failed" : "done";
  } catch (e) {
    job.status = "failed";
    if (!job.steps.some((s) => s.status === "failed")) job.warnings.push(`Restore aborted: ${e.message}`);
  } finally {
    job.finishedAt = new Date().toISOString();
    saveJob(job);
    cleanupExtracted();
    deps.clearProgress();
  }
}

class RestoreContext {
  private readonly dir = extractDir();
  private readonly backupMainDb: Record<string, unknown>;

  constructor(
    private readonly job: RestoreJob,
    private readonly deps: RestoreDeps,
    private readonly manifest: FullBackupManifest,
    private readonly password: string | null
  ) {
    this.backupMainDb = readExtractedJson(this.dir, manifest.dappmanagerFiles.mainDb, {});
  }

  async run(current: FullBackupRestoreStep): Promise<void> {
    if (current.id.startsWith("package:")) return this.restorePackage(current.id.slice("package:".length));
    switch (current.id) {
      case "snapshot":
        return this.snapshot();
      case "pause-auto-updates":
        return this.pauseAutoUpdates();
      case "dappmanager-settings":
        return this.restoreDappmanagerSettings();
      case "staker-selections":
        return this.restoreStakerSelections();
      case "https-mappings":
        return this.restoreHttpsMappings();
      case "admin-login":
        return this.restoreAdminLogin();
      case "finish":
        return this.resumeAutoUpdates();
      default:
        throw Error(`Unknown restore step ${current.id}`);
    }
  }

  private async snapshot(): Promise<void> {
    if (!this.password) throw Error("Interrupted before the safety snapshot was taken");
    this.job.safetySnapshot = await this.deps.writeSafetySnapshot(this.password);
  }

  private pauseAutoUpdates(): void {
    const current = (this.job.previousAutoUpdateSettings ?? {}) as Record<string, { enabled?: boolean }>;
    const paused: Record<string, { enabled: boolean }> = {
      "system-packages": { enabled: false },
      "my-packages": { enabled: false }
    };
    // Per-package settings override "my-packages", so disable them too
    for (const id of Object.keys(current)) paused[id] = { ...current[id], enabled: false };
    db.writeMainDbKeysRaw({ [AUTO_UPDATE_SETTINGS_KEY]: paused });
  }

  async resumeAutoUpdates(): Promise<void> {
    const settings =
      this.job.mode === "clone" && AUTO_UPDATE_SETTINGS_KEY in this.backupMainDb
        ? this.backupMainDb[AUTO_UPDATE_SETTINGS_KEY]
        : this.job.previousAutoUpdateSettings;
    db.writeMainDbKeysRaw({ [AUTO_UPDATE_SETTINGS_KEY]: settings ?? {} });
    this.deps.refreshGlobalEnvFile();
  }

  /** Clone only. Staker selections are restored after their packages */
  private restoreDappmanagerSettings(): void {
    // Auto-updates stay paused until the last step
    const { [AUTO_UPDATE_SETTINGS_KEY]: _later, ...mainDb } = pickKeys(this.backupMainDb, mainDbIncludedKeys);
    for (const key of stakerKeys) delete mainDb[key];
    db.writeMainDbKeysRaw(mainDb);
    const cacheDb = readExtractedJson(this.dir, this.manifest.dappmanagerFiles.cacheDb, {});
    db.writeCacheDbKeysRaw(pickKeys(cacheDb, cacheDbIncludedKeys));
    const nexusDb = readExtractedJson<Record<string, unknown>>(this.dir, this.manifest.dappmanagerFiles.nexusDb, {});
    const history = (pickKeys(nexusDb, nexusDbIncludedKeys)["nexus-chat-history"] ?? {}) as object;
    const currentHistory = (db.readNexusDbRaw()["nexus-chat-history"] ?? {}) as object;
    db.writeNexusDbKeysRaw({ "nexus-chat-history": { ...currentHistory, ...history } });
    this.deps.refreshGlobalEnvFile();
  }

  /**
   * Clone takes the backup's staker selections. Merge takes one only where
   * this node has none, never replacing this node's choice. Either way a
   * client is only selected once its package step has succeeded: the staker
   * daemon unselects a client that is not installed
   */
  private async restoreStakerSelections(): Promise<void> {
    const doneSteps = new Set(this.job.steps.filter((s) => s.status === "done").map((s) => s.id));
    const restored = new Set(
      this.job.packagePlans
        .filter((p) => p.action !== "remove" && doneSteps.has(`package:${p.dnpName}`))
        .map((p) => p.dnpName)
    );
    const current = db.readMainDbRaw();
    const values: Record<string, unknown> = {};
    for (const key of stakerKeys) {
      if (!(key in this.backupMainDb)) continue;
      const value = this.backupMainDb[key];
      if (this.job.mode === "merge" && (isEmptySelection(value) || !isEmptySelection(current[key]))) continue;
      if (typeof value === "string" && value && !restored.has(value)) continue;
      if (value === current[key] || (isEmptySelection(value) && isEmptySelection(current[key]))) continue;
      values[key] = value;
    }
    if (Object.keys(values).length === 0) return;
    db.writeMainDbKeysRaw(values);
    this.deps.refreshGlobalEnvFile();
    // The packages were installed before these selections existed
    await this.deps.applyStakerSelections();
  }

  /** Packages whose staker role conflicts with this node's own selection */
  private stakerConflicts(): Set<string> {
    const conflicts = new Set<string>();
    if (this.job.mode === "clone") return conflicts;
    const current = db.readMainDbRaw();
    for (const key of stakerKeys) {
      const backupValue = this.backupMainDb[key];
      // No selection on this node is not a conflict: the backup's one is taken after the packages
      if (isEmptySelection(current[key])) continue;
      if (typeof backupValue === "string" && backupValue && current[key] !== backupValue) conflicts.add(backupValue);
    }
    return conflicts;
  }

  /**
   * Staker selections this node has once the restore ends, see
   * restoreStakerSelections: the backup's ones, except that merge keeps the
   * ones this node already has
   */
  private stakerSelectionsAfterRestore(): Record<string, unknown> {
    const current = db.readMainDbRaw();
    const selections: Record<string, unknown> = {};
    for (const key of stakerKeys) {
      const keepCurrent = !(key in this.backupMainDb) || (this.job.mode === "merge" && !isEmptySelection(current[key]));
      selections[key] = keepCurrent ? current[key] : this.backupMainDb[key];
    }
    return selections;
  }

  private async restorePackage(dnpName: string): Promise<void> {
    const plan = this.job.packagePlans.find((p) => p.dnpName === dnpName);
    if (!plan) throw Error(`No restore plan for ${dnpName}`);
    const installed = (await this.deps.listPackages()).find((p) => p.dnpName === dnpName);

    if (plan.action === "remove") {
      // Already removed when this step runs again after an interruption
      if (installed) await this.deps.removePackage(dnpName);
      return;
    }

    const entry = this.manifest.packages.find((p) => p.dnpName === dnpName);
    if (!entry) throw Error(`${dnpName} is not in the backup`);
    let userSettings = withCurrentGlobalEnvs(
      readExtractedJson<UserSettings>(this.dir, entry.files.userSettings, {}),
      this.deps.getGlobalEnvs()
    );
    // System packages may carry hardcoded IPs from another network range
    if (entry.isCore) userSettings = { ...userSettings, networks: undefined };
    if (this.stakerConflicts().has(dnpName) && userSettings.networks) {
      userSettings = { ...userSettings, networks: undefined };
      this.job.warnings.push(
        `${dnpName}: this node already uses another client for the same staker network, so it is restored without its staker role`
      );
    }

    // A Web3Signer that had no keys when it was backed up has nothing to
    // import: it is restored like any other validator, without its data,
    // which leaves one that already runs on this node as it is
    if (entry.slashingProtection && entry.slashingProtection.pubkeys.length > 0) {
      return this.restoreWeb3signerThroughBrain(entry, plan.action, installed, userSettings);
    }

    // Never start a package before its data is in place: it would initialise
    // fresh state (new keys, an empty slashing DB, a new tailnet device)
    // first. A validator installed without data stays stopped too; one
    // already running on this node whose data is kept is left as it is
    const awaitsDataOrUser = plan.restoreData || (plan.validator && plan.action === "install");
    const start = this.startsAfterRestore(entry, plan.validator, installed);
    const startNow = !awaitsDataOrUser && start;
    // Staker code must not start it either, see db.fullBackupRestoreHeldStopped.
    // It never starts an unselected client, but it starts a selected one
    // whenever it runs: one the backup recorded stopped stays held
    const heldStopped = !start && isSelectedStakerClient(dnpName, this.stakerSelectionsAfterRestore());
    holdStopped(dnpName, awaitsDataOrUser || heldStopped);
    if (plan.action === "install" || plan.action === "update") {
      await this.deps.installPackage({
        dnpName,
        version: entry.version,
        origin: entry.origin,
        userSettings,
        start: startNow
      });
    } else if (installed) {
      await this.deps.applySettings({ dnpName, isCore: entry.isCore, userSettings, start: startNow });
    }

    if (plan.restoreData) await this.restorePackageData(entry, plan.validator);
    if (plan.validator) {
      if (!plan.restoreData && plan.action === "install") await this.stopPackage(dnpName);
      return;
    }
    if (startNow) return;
    holdStopped(dnpName, heldStopped);
    if (start) await this.deps.startPackage(dnpName);
  }

  /**
   * Whether the package is started once it is restored. Decided from the
   * backup and from this node as the restore found it, so a step that runs
   * again after a restart decides the same.
   *
   * A package starts as a whole or not at all: a service that was not
   * running in the backup may be one that runs once and exits (a database
   * migration, an init step), which the others need on a new node
   */
  private startsAfterRestore(
    entry: FullBackupPackageEntry,
    validator: boolean,
    installed: InstalledPackageData | undefined
  ): boolean {
    const { dnpName } = entry;
    if (entry.isCore) return true;
    const runningHere = this.job.runningHere
      ? (this.job.runningHere[dnpName] ?? [])
      : installed
        ? activeServices(installed)
        : [];
    // An execution or consensus client that the staker config does not
    // select was stopped on the backed-up node, and running it next to the
    // selected one syncs a second chain copy: do not start it. One the user
    // runs on this node anyway is left running
    const unselectedClient =
      runningHere.length === 0 && isUnselectedStakerClient(dnpName, this.stakerSelectionsAfterRestore());
    // Validators are started as before: never once their data is restored
    const recorded = validator ? undefined : entry.runningServices;
    // Clone makes the backed-up node's state this node's, including a
    // client the user ran there by hand
    if (recorded && this.job.mode === "clone") return recorded.length > 0;
    if (unselectedClient) return false;
    if (!recorded) return true;
    // Merge never stops what runs on this node
    return recorded.length > 0 || runningHere.length > 0;
  }

  /**
   * Web3Signer from a backup made to move or reinstall a node: its keys were
   * removed from the old node with their exact slashing protection. The
   * keystore files are not written back, since Web3Signer would load them
   * without it. The package runs with no new keys (nothing to sign), the
   * keys are imported through the Staking Brain with the slashing
   * protection, tags and fee recipients from the backup, and the package is
   * stopped so the user starts it consciously.
   *
   * The brain DB is not restored: the brain deletes DB entries whose key is
   * not in Web3Signer, and the import rebuilds them.
   */
  private async restoreWeb3signerThroughBrain(
    entry: FullBackupPackageEntry,
    action: FullBackupRestorePackagePlan["action"],
    installed: InstalledPackageData | undefined,
    userSettings: UserSettings
  ): Promise<void> {
    const { dnpName } = entry;
    // A stopped Web3Signer on this node may hold keys that run elsewhere:
    // never start it on the user's behalf. Installing or configuring it
    // below starts every service, so each one the import needs must run now
    const stopped = installed ? stoppedKeyServices(installed) : [];
    if (stopped.length > 0) {
      throw Error(
        `${dnpName} is stopped on this node (${stopped.join(", ")} not running). Start it and restore again, so the backup's validator keys can be imported through its Staking Brain`
      );
    }
    if (action === "install" || action === "update") {
      await this.deps.installPackage({
        dnpName,
        version: entry.version,
        origin: entry.origin,
        userSettings,
        start: true
      });
    } else {
      await this.deps.applySettings({ dnpName, isCore: entry.isCore, userSettings, start: true });
    }

    try {
      await this.importValidatorKeys(entry);
    } finally {
      await this.stopPackage(dnpName);
    }
  }

  private async importValidatorKeys(entry: FullBackupPackageEntry): Promise<void> {
    const { dnpName } = entry;
    const pubkeys = entry.slashingProtection?.pubkeys ?? [];
    if (pubkeys.length === 0) return;

    const interchange = readExtractedJson<unknown>(this.dir, entry.slashingProtection?.file, null);
    if (!isInterchange(interchange)) {
      throw Error(`${dnpName}: the slashing protection is missing from the backup, no keys imported`);
    }
    const { keystores: keystoresItem, brainDb } = findWeb3signerItems(entry.backup);
    const keystoresTar = extractedFilePath(this.dir, keystoresItem?.file);
    if (!keystoresItem || !keystoresTar) throw Error(`${dnpName}: the keystores are missing from the backup`);

    const { keystores, settings } = await readBackedUpKeys({
      keystoresTar,
      keystoresPath: keystoresItem.path,
      brainDbTar: extractedFilePath(this.dir, brainDb?.file)
    });
    const missing = pubkeys.filter((pubkey) => !keystores.has(pubkey));
    // Web3Signer exports no entry for a key that has never signed: such a
    // key is imported, but not reported as protected
    const covered = interchangePubkeys(interchange);
    const withoutHistory = pubkeys.filter((pubkey) => keystores.has(pubkey) && !covered.has(pubkey));

    const client = this.deps.brainClient(dnpName);
    await this.deps.waitForBrain(client);
    const result = await importKeysThroughBrain(client, {
      keystores: pubkeys.flatMap((pubkey) => keystores.get(pubkey) ?? []),
      settings,
      interchange
    });

    if (withoutHistory.length > 0) {
      this.job.warnings.push(
        `${dnpName}: the backup holds no slashing protection for ${withoutHistory.length} of its validator keys (${someOf(withoutHistory.map(shortPubkey))}): Web3Signer had no signing history for them when they were removed from the old node. That is right only if they have never validated.`
      );
    }
    if (result.duplicates.length > 0) {
      this.job.warnings.push(
        `${dnpName}: ${result.duplicates.length} validator keys were already loaded in this node's Web3Signer (${someOf(result.duplicates.map(shortPubkey))}). Web3Signer does not import slashing protection for keys it already has, so the backup's slashing protection was not applied to them, unless an earlier attempt of this restore imported them. Otherwise start the package only after the old node has been off for at least 2 epochs (about 13 minutes on Ethereum).`
      );
    }

    if (result.withoutSettings.length > 0) {
      this.job.warnings.push(
        `${dnpName}: ${result.withoutSettings.length} validator keys had no tag or fee recipient in the backed-up Staking Brain; they were imported as "solo" with the burn address as fee recipient. Set their fee recipient in the Staking Brain before starting the package.`
      );
    }
    const problems = [
      ...result.failed,
      ...missing.map((pubkey) => `${pubkey}: keystore or password not in the backup`)
    ];
    if (problems.length > 0) {
      throw Error(
        `${result.imported.length} of ${pubkeys.length} validator keys imported with their slashing protection. Not imported: ${problems.join("; ")}`
      );
    }
  }

  private async stopPackage(dnpName: string): Promise<void> {
    const pkg = (await this.deps.listPackages()).find((p) => p.dnpName === dnpName);
    for (const container of pkg?.containers ?? []) {
      if (container.running) await this.deps.stopContainer(container.containerName);
    }
    if (!this.job.stoppedValidators.includes(dnpName)) this.job.stoppedValidators.push(dnpName);
  }

  /**
   * Write the manifest `backup` data into the stopped package, for the caller
   * to start (validators stay stopped). Each item is the tar the docker archive API
   * produced for its path, so extracting it into the parent folder puts it
   * back at the same path. Existing files are overwritten; files that are
   * not in the backup are left in place.
   */
  private async restorePackageData(entry: FullBackupPackageEntry, validator: boolean): Promise<void> {
    const pkg = (await this.deps.listPackages()).find((p) => p.dnpName === entry.dnpName);
    if (!pkg) throw Error(`${entry.dnpName} is not installed`);
    // Normally nothing runs here; a `pid: service:` compose may have started
    for (const container of pkg.containers) {
      if (container.running) await this.deps.stopContainer(container.containerName);
    }

    for (const item of entry.backup) {
      const tarFile = extractedFilePath(this.dir, item.file);
      if (!tarFile) continue;
      const container = pkg.containers.find((c) => !item.service || c.serviceName === item.service);
      if (!container) {
        this.job.warnings.push(
          `${entry.dnpName}: no container for service ${item.service}, "${item.name}" not restored`
        );
        continue;
      }
      const dirPath = path.posix.dirname(item.path);
      await ensureContainerDir(this.deps, container.containerName, dirPath, tarFile);
      await this.deps.putArchive(container.containerName, dirPath, tarFile);
    }

    if (validator && !this.job.stoppedValidators.includes(entry.dnpName)) {
      this.job.stoppedValidators.push(entry.dnpName);
    }
  }

  private async restoreHttpsMappings(): Promise<void> {
    const mappings = readExtractedJson<FullBackupHttpsMappings>(
      this.dir,
      this.manifest.dappmanagerFiles.httpsMappings,
      []
    );
    if (mappings.length === 0) return;
    const installed = new Set((await this.deps.listPackages()).map((p) => p.dnpName));
    const restored = new Set(
      this.job.steps.filter((s) => s.status === "done").map((s) => s.id.replace(/^package:/, ""))
    );
    const existing = new Set((await this.deps.getHttpsMappings()).map((m) => m.fromSubdomain));
    for (const mapping of mappings) {
      if (existing.has(mapping.fromSubdomain) || !installed.has(mapping.dnpName)) continue;
      // Merge only adds mappings for packages restored by this job
      if (this.job.mode === "merge" && !restored.has(mapping.dnpName)) continue;
      try {
        await this.deps.addHttpsMapping(mapping);
      } catch (e) {
        this.job.warnings.push(`HTTPS mapping ${mapping.fromSubdomain} not restored: ${e.message}`);
      }
    }
  }

  /** Last step: after it the admin logs in with the backed-up node's password */
  private restoreAdminLogin(): void {
    const files = this.manifest.dappmanagerFiles;
    const copies: [string | undefined, string][] = [
      [files.adminPasswords, params.ADMIN_PASSWORDS_JSON_FILE],
      [files.adminStatus, params.ADMIN_STATUS_JSON_FILE],
      [files.adminRecoveryToken, params.ADMIN_RECOVERY_FILE]
    ];
    for (const [archivePath, target] of copies) {
      const source = extractedFilePath(this.dir, archivePath);
      if (source) fs.copyFileSync(source, target);
    }
  }
}
