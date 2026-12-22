import "mocha";
import { expect } from "chai";
import fs from "fs";
import os from "os";
import path from "path";
import { JsonFileDb } from "../../src/jsonFileDb.js";
import { PlainTextFileDb } from "../../src/plainTextFileDb.js";
import { writeFileAtomic } from "../../src/writeFileAtomic.js";

describe("writeFileAtomic", () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "write-file-atomic-"));
    file = path.join(dir, "db.json");
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Run `fn` with fsync failing, as when the disk fails after part of the data was written */
  function withFailingFsync(fn: () => void): void {
    const { fsyncSync } = fs;
    fs.fsyncSync = () => {
      throw Error("disk error");
    };
    try {
      fn();
    } finally {
      fs.fsyncSync = fsyncSync;
    }
  }

  it("creates a file and replaces its content, leaving no temp file", () => {
    writeFileAtomic(file, "first, longer content");
    writeFileAtomic(file, "second");
    expect(fs.readFileSync(file, "utf8")).to.equal("second");
    expect(fs.readdirSync(dir)).to.deep.equal(["db.json"]);
  });

  it("keeps the mode of the file", () => {
    for (const mode of [0o600, 0o666]) {
      fs.writeFileSync(file, "old");
      fs.chmodSync(file, mode);
      writeFileAtomic(file, "new");
      expect(fs.statSync(file).mode & 0o777).to.equal(mode);
    }
  });

  it("keeps the old file if the write fails", () => {
    fs.writeFileSync(file, "old");
    withFailingFsync(() => expect(() => writeFileAtomic(file, "new")).to.throw("disk error"));
    expect(fs.readFileSync(file, "utf8")).to.equal("old");
    expect(fs.readdirSync(dir)).to.deep.equal(["db.json"]);
  });

  it("writes through a symlink", () => {
    const link = path.join(dir, "link.json");
    fs.writeFileSync(file, "old");
    fs.symlinkSync(file, link);
    writeFileAtomic(link, "new");
    expect(fs.lstatSync(link).isSymbolicLink()).to.equal(true);
    expect(fs.readFileSync(file, "utf8")).to.equal("new");
  });

  it("file dbs keep their data if a write fails", () => {
    const db = new JsonFileDb<{ admin?: string }>(path.join(dir, "new-dir", "passwords.json"), {});
    db.write({ admin: "hash" });
    withFailingFsync(() => expect(() => db.write({ admin: "other" })).to.throw("disk error"));
    expect(db.read()).to.deep.equal({ admin: "hash" });

    const textDb = new PlainTextFileDb(file);
    textDb.write("token");
    expect(textDb.read()).to.equal("token");
  });
});
