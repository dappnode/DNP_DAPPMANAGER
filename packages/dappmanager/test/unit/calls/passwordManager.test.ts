import "mocha";
import { expect } from "chai";
import fs from "fs";
import os from "os";
import path from "path";
import { setHostPassword } from "../../../src/calls/passwordManager.js";

describe("calls / passwordManager setHostPassword", () => {
  const originalPath = process.env.PATH;
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "password-manager-"));
    process.env.PATH = `${dir}:${originalPath}`;
  });

  afterEach(() => {
    process.env.PATH = originalPath;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function writeCommand(name: string, script: string): void {
    fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  }

  it("does not put the password in the error when the command fails", async () => {
    const password = "My-Secret-Pass";
    writeCommand("docker", `echo "Cannot connect to the Docker daemon, args: $*" >&2; exit 125`);
    try {
      await setHostPassword("image", password);
    } catch (e) {
      expect(e.message).to.include("Cannot connect to the Docker daemon");
      expect(`${e.message} ${e.stack} ${JSON.stringify(e)}`).to.not.include(password);
      return;
    }
    throw Error("Expected an error");
  });

  it("sets passwords with spaces and shell characters as typed", async () => {
    // Runs the container's command here: `docker run ... -e PASS=<value> image sh -c <script>`
    writeCommand(
      "docker",
      `while [ "$1" != "-e" ]; do shift; done
export "$2"
shift 3
exec "$@"`
    );
    writeCommand("chpasswd", `cat > "${dir}/chpasswd-input"`);
    const password = `two  spaces * $HOME \`id\` $(id) "quoted" \\n; exit 1 `;
    await setHostPassword("image", password);
    expect(fs.readFileSync(path.join(dir, "chpasswd-input"), "utf8")).to.equal(`dappnode:${password}\n`);
  });
});
