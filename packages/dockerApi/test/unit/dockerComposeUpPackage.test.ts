import "mocha";
import { expect } from "chai";
import fs from "fs";
import os from "os";
import path from "path";
import { docker } from "../../src/api/docker.js";
import { dockerComposeUpPackage } from "../../src/dockerComposeUp.js";

describe("dockerComposeUpPackage", () => {
  const dnpName = "geth.dnp.dappnode.eth";
  const originalPath = process.env.PATH;
  const originalListContainers = docker.listContainers;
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
    docker.listContainers = (async () => []) as typeof docker.listContainers;
  });

  afterEach(() => {
    process.env.PATH = originalPath;
    docker.listContainers = originalListContainers;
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
});
