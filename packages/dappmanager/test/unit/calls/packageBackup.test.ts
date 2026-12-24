import "mocha";
import { expect } from "chai";
import fs from "fs";
import os from "os";
import path from "path";
import sinon from "sinon";
import tar from "tar-stream";
import * as db from "@dappnode/db";
import { docker } from "@dappnode/dockerapi";
import { params } from "@dappnode/params";
import { backupGet } from "../../../src/calls/backupGet.js";
import { backupRestore } from "../../../src/calls/backupRestore.js";
import { disconnectDocker } from "../../../../dockerApi/test/disconnectDocker.js";
import { dockerApiResponseContainers } from "../../../../dockerApi/test/unit/dockerApiSamples/containers.js";

describe("calls / backupGet and backupRestore", () => {
  const dnpName = "backup-test.dnp.dappnode.eth";
  const backup = [
    { name: "config", path: "/data/config.json" },
    { name: "keystore", path: "/data/keystore" },
    // Only exists while the database is open
    { name: "db-wal", path: "/data/db.sqlite-wal" }
  ];
  /** Paths that exist in the container */
  let existing: string[];
  let reconnectDocker: () => void;

  beforeEach(() => {
    fs.mkdirSync(params.TEMP_TRANSFER_DIR, { recursive: true });
    existing = ["/data/config.json"];
    reconnectDocker = disconnectDocker();
    sinon.stub(docker, "listContainers").resolves([
      {
        ...dockerApiResponseContainers[0],
        Names: [`/DAppNodePackage-${dnpName}`],
        Labels: { "com.docker.compose.service": dnpName, "dappnode.dnp.dnpName": dnpName },
        State: "exited"
      }
    ]);
    sinon.stub(docker, "getContainer").returns({
      getArchive: async ({ path: itemPath }: { path: string }) => {
        if (!existing.includes(itemPath)) {
          throw Object.assign(Error(`Could not find the file ${itemPath}`), { statusCode: 404 });
        }
        const pack = tar.pack();
        pack.entry({ name: path.basename(itemPath) }, "content");
        pack.finalize();
        return pack;
      },
      putArchive: async (stream: NodeJS.ReadableStream) => {
        for await (const _chunk of stream) {
          // Read it all, as docker does
        }
      },
      infoArchive: async ({ path: itemPath }: { path: string }) => {
        if (itemPath !== "/data") throw Object.assign(Error("not found"), { statusCode: 404 });
        const stat = Buffer.from(JSON.stringify({ name: "data", mode: 0o20000000000 })).toString("base64");
        return { resume: () => undefined, headers: { "x-docker-container-path-stat": stat } };
      }
    } as unknown as ReturnType<typeof docker.getContainer>);
  });

  afterEach(() => {
    sinon.restore();
    reconnectDocker();
    db.clearCacheDb();
    db.clearMainDb();
    fs.rmSync(params.TEMP_TRANSFER_DIR, { recursive: true, force: true });
  });

  /** As a user does: the restore deletes the file of the last backup before it reads the upload */
  function uploadBackup(fileId: string): void {
    const uploaded = path.join(params.TEMP_TRANSFER_DIR, "uploaded");
    fs.copyFileSync(db.fileTransferPath.get(fileId) as string, uploaded);
    db.fileTransferPath.set(fileId, uploaded);
  }

  it("returns the items that are missing in the backup, and that could not be restored", async () => {
    const { fileId, failedItems } = await backupGet({ dnpName, backup });
    expect(failedItems).to.deep.equal([{ name: "keystore", reason: "path /data/keystore does not exist" }]);

    uploadBackup(fileId);
    const restored = await backupRestore({ dnpName, backup, fileId });
    expect(restored.failedItems).to.deep.equal([{ name: "keystore", reason: "keystore not found in the backup file" }]);
  });

  it("leaves a stopped package stopped after restoring its data", async () => {
    db.pendingStarts.set(dnpName, { services: ["main"], reason: "switch", newClient: "other.dnp.dappnode.eth" });
    const { fileId } = await backupGet({ dnpName, backup });
    expect(db.pendingStarts.get(dnpName)?.services).to.deep.equal(["main"]);

    uploadBackup(fileId);
    await backupRestore({ dnpName, backup, fileId });
    expect(db.pendingStarts.get(dnpName)).to.equal(undefined);
  });

  it("returns no failed items if all were copied", async () => {
    existing = backup.map((item) => item.path);
    const { fileId, failedItems } = await backupGet({ dnpName, backup });
    expect(failedItems).to.deep.equal([]);
    uploadBackup(fileId);
    expect((await backupRestore({ dnpName, backup, fileId })).failedItems).to.deep.equal([]);
  });

  it("starts a validator later if the dappmanager restarts during its backup", async () => {
    // Docker compose changes the state of the container, and copies the main db
    const testDir = fs.mkdtempSync(path.join(os.tmpdir(), "package-backup-"));
    const statePath = path.join(testDir, "state");
    fs.writeFileSync(statePath, "running");
    fs.writeFileSync(
      path.join(testDir, "docker"),
      `#!/bin/sh\ncp ${params.DB_MAIN_PATH} ${testDir}/db-$4\n[ $4 = stop ] && echo exited > ${statePath} || echo running > ${statePath}\n`,
      { mode: 0o755 }
    );
    const [container] = await docker.listContainers();
    (docker.listContainers as sinon.SinonStub).callsFake(async () => [
      { ...container, State: fs.readFileSync(statePath, "utf8").trim() }
    ]);
    const originalPath = process.env.PATH;
    process.env.PATH = `${testDir}:${originalPath}`;
    try {
      await backupGet({ dnpName, backup: [{ name: "slashing-protection", path: "/data/config.json" }] });
      const recorded = JSON.parse(fs.readFileSync(path.join(testDir, "db-stop"), "utf8"))["pending-starts"][dnpName];
      expect(recorded).to.deep.include({ services: [dnpName], reason: "backup" });
      expect(fs.readFileSync(statePath, "utf8").trim()).to.equal("running");
      expect(db.pendingStarts.get(dnpName)).to.equal(undefined);
    } finally {
      process.env.PATH = originalPath;
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  });

  it("records the package to tell the user if the dappmanager restarts during its restore", async () => {
    const getRecorded = (): unknown[] => Object.values(db.readMainDbRaw()["backups-in-progress"] ?? {});
    const { fileId } = await backupGet({ dnpName, backup });
    const { putArchive, ...container } = docker.getContainer("");
    let recorded: unknown[] = [];
    (docker.getContainer as sinon.SinonStub).returns({
      ...container,
      putArchive: async (stream: NodeJS.ReadableStream) => {
        recorded = getRecorded();
        return await putArchive(stream, { path: "" });
      }
    });
    uploadBackup(fileId);
    await backupRestore({ dnpName, backup, fileId });
    expect(recorded).to.have.length(1);
    expect(recorded[0]).to.deep.include({ type: "restore", dnpNames: [dnpName], isValidator: true });
    expect(getRecorded()).to.deep.equal([]);

    // Also if it fails
    const { fileId: otherFileId } = await backupGet({ dnpName, backup });
    uploadBackup(otherFileId);
    const error = await backupRestore({
      dnpName,
      backup: [{ name: "other", path: "/data/other" }],
      fileId: otherFileId
    }).catch((e) => e);
    expect(error?.message).to.include("Could not unbackup any item");
    expect(getRecorded()).to.deep.equal([]);
  });

  it("still fails if no item could be copied", async () => {
    existing = [];
    try {
      await backupGet({ dnpName, backup });
    } catch (e) {
      expect(e.message).to.include("Could not backup any item");
      return;
    }
    throw Error("Expected an error");
  });
});
