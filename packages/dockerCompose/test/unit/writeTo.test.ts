import "mocha";
import { expect } from "chai";
import fs from "fs";
import os from "os";
import path from "path";
import { ComposeEditor } from "../../src/index.js";

describe("ComposeEditor writeTo", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "compose-write-"));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("replaces the compose file, and keeps the old one if the write fails", () => {
    const composePath = path.join(dir, "example.dnp.dappnode.eth", "docker-compose.yml");
    const editor = (image: string): ComposeEditor =>
      new ComposeEditor({
        version: "3.5",
        services: { example: { container_name: "example", image } }
      });

    editor("example:0.1.0").writeTo(composePath);
    editor("example:0.2.0").writeTo(composePath);
    expect(fs.readFileSync(composePath, "utf8")).to.include("example:0.2.0");
    expect(fs.readdirSync(path.dirname(composePath))).to.deep.equal(["docker-compose.yml"]);

    const { fsyncSync } = fs;
    fs.fsyncSync = () => {
      throw Error("disk error");
    };
    try {
      expect(() => editor("example:0.3.0").writeTo(composePath)).to.throw("disk error");
    } finally {
      fs.fsyncSync = fsyncSync;
    }
    expect(fs.readFileSync(composePath, "utf8")).to.include("example:0.2.0");
  });
});
