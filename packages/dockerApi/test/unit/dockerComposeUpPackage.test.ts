import "mocha";
import { expect } from "chai";
import fs from "fs";
import os from "os";
import path from "path";
import { docker } from "../../src/api/docker.js";
import { dockerComposeUpPackage } from "../../src/dockerComposeUp.js";
import { disconnectDocker } from "../disconnectDocker.js";

describe("dockerComposeUpPackage", () => {
  const dnpName = "geth.dnp.dappnode.eth";
  const originalPath = process.env.PATH;
  const originalListContainers = docker.listContainers;
  let reconnectDocker: () => void;
  let testDir: string;
  let composePath: string;

  /** Arguments of each `docker` command run, without the compose path */
  const getCommands = (): string[] =>
    fs.readFileSync(path.join(testDir, "commands"), "utf8").replaceAll(` -f ${composePath}`, "").trim().split("\n");

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), "docker-compose-up-"));
    composePath = path.join(testDir, "docker-compose.yml");
    fs.writeFileSync(
      composePath,
      `
services:
  geth:
    image: geth:0.1.0
    container_name: DAppNodePackage-${dnpName}
`
    );
    // Fake docker command that logs its arguments when it starts and when it ends
    fs.writeFileSync(
      path.join(testDir, "docker"),
      `#!/bin/sh\necho "$@" >> ${testDir}/commands\nsleep 0.1\necho end >> ${testDir}/commands\n`,
      { mode: 0o755 }
    );
    process.env.PATH = `${testDir}:${originalPath}`;
    reconnectDocker = disconnectDocker(docker);
    docker.listContainers = (async () => []) as typeof docker.listContainers;
  });

  afterEach(() => {
    process.env.PATH = originalPath;
    docker.listContainers = originalListContainers;
    reconnectDocker();
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  it("Waits for the call in progress before reading the containers status", async () => {
    const events: string[] = [];
    await Promise.all([
      dockerComposeUpPackage({ composeArgs: { dnpName, composePath }, upAll: true }).then(() =>
        events.push("first up")
      ),
      dockerComposeUpPackage({
        composeArgs: { dnpName, composePath },
        upAll: false,
        containersStatus: async () => {
          events.push("read status");
          return { geth: { targetStatus: "running", dockerTimeout: undefined } };
        }
      })
    ]);

    expect(events).to.deep.equal(["first up", "read status"]);
    expect(getCommands()).to.deep.equal(["compose up --detach", "end", "compose up --detach", "end"]);
  });

  it("Does not start a service that is stopped", async () => {
    await dockerComposeUpPackage({
      composeArgs: { dnpName, composePath },
      upAll: false,
      containersStatus: async () => ({ geth: { targetStatus: "stopped", dockerTimeout: undefined } })
    });

    expect(getCommands()).to.deep.equal(["compose up --no-start", "end"]);
  });

  it("Throws if there is a call in progress and it should not wait", async () => {
    const first = dockerComposeUpPackage({ composeArgs: { dnpName, composePath }, upAll: true });
    const error = await dockerComposeUpPackage({
      composeArgs: { dnpName, composePath },
      upAll: true,
      waitIfBusy: false
    }).catch((e) => e);
    await first;

    expect(error?.message).to.include("is in progress");
    expect(getCommands()).to.deep.equal(["compose up --detach", "end"]);
  });

  describe("editCompose", () => {
    const addLine = (line: string): void => fs.appendFileSync(composePath, `# ${line}\n`);
    /** Fake docker command that fails if the compose file includes "bad" */
    const failIfBad = (onFail = ""): void =>
      fs.writeFileSync(
        path.join(testDir, "docker"),
        `#!/bin/sh\necho "$@" >> ${testDir}/commands\nsleep 0.1\nif grep -q bad ${composePath}; then ${onFail} echo "up failed" >&2; exit 1; fi\n`
      );

    it("Puts the previous compose back and starts the same services if the up fails", async () => {
      failIfBad();
      const previousCompose = fs.readFileSync(composePath, "utf8");
      let statusReads = 0;
      const error = await dockerComposeUpPackage({
        composeArgs: { dnpName, composePath },
        upAll: false,
        // The failed up leaves the container created
        containersStatus: async () => ({
          geth: { targetStatus: statusReads++ ? "stopped" : "running", dockerTimeout: undefined }
        }),
        editCompose: () => addLine("bad")
      }).catch((e) => e);

      expect(error?.message).to.match(/up failed\. Reverted the change$/);
      expect(fs.readFileSync(composePath, "utf8")).to.equal(previousCompose);
      expect(getCommands()).to.deep.equal(["compose up --detach", "compose up --detach"]);
    });

    it("Tells that the package could not be started again if the up fails also with the previous compose", async () => {
      fs.writeFileSync(path.join(testDir, "docker"), `#!/bin/sh\necho "up failed" >&2; exit 1\n`);
      const previousCompose = fs.readFileSync(composePath, "utf8");
      const error = await dockerComposeUpPackage({
        composeArgs: { dnpName, composePath },
        upAll: true,
        editCompose: () => addLine("bad")
      }).catch((e) => e);

      expect(error?.message).to.match(/up failed\. Reverted the change, but the package could not be started again/);
      expect(fs.readFileSync(composePath, "utf8")).to.equal(previousCompose);
    });

    it("Does not start a stopped service after putting the previous compose back", async () => {
      failIfBad();
      await dockerComposeUpPackage({
        composeArgs: { dnpName, composePath },
        upAll: false,
        containersStatus: async () => ({ geth: { targetStatus: "stopped", dockerTimeout: undefined } }),
        editCompose: () => addLine("bad")
      }).catch(() => {});

      expect(getCommands()).to.deep.equal(["compose up --no-start", "compose up --no-start"]);
    });

    it("Edits the compose once the call in progress has ended, also if that one fails", async () => {
      failIfBad();
      const previousCompose = fs.readFileSync(composePath, "utf8");
      const [first, second] = await Promise.allSettled(
        ["bad", "good"].map((line) =>
          dockerComposeUpPackage({
            composeArgs: { dnpName, composePath },
            upAll: true,
            editCompose: () => addLine(line)
          })
        )
      );

      expect([first.status, second.status]).to.deep.equal(["rejected", "fulfilled"]);
      expect(fs.readFileSync(composePath, "utf8")).to.equal(`${previousCompose}# good\n`);
    });

    it("Does not undo the change of another writer", async () => {
      failIfBad(`echo "# other" >> ${composePath};`);
      const previousCompose = fs.readFileSync(composePath, "utf8");
      const error = await dockerComposeUpPackage({
        composeArgs: { dnpName, composePath },
        upAll: true,
        editCompose: () => addLine("bad")
      }).catch((e) => e);

      expect(error?.message).to.include("up failed").and.not.include("Reverted");
      expect(fs.readFileSync(composePath, "utf8")).to.equal(`${previousCompose}# bad\n# other\n`);
      expect(getCommands()).to.deep.equal(["compose up --detach"]);
    });
  });
});
