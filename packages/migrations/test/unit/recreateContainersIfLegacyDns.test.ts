import { expect } from "chai";
import fs from "fs";
import os from "os";
import path from "path";
import { docker } from "@dappnode/dockerapi";
import { params } from "@dappnode/params";
import { getDockerComposePath } from "@dappnode/utils";
import { recreateContainersIfLegacyDns } from "../../src/recreateContainersIfLegacyDns.js";
import { disconnectDocker } from "../../../dockerApi/test/disconnectDocker.js";

describe("recreateContainersIfLegacyDns", () => {
  const { listContainers, getContainer } = docker;
  const originalPath = process.env.PATH;
  const legacyDnpName = "legacy.dnp.dappnode.eth";
  const okDnpName = "ok.dnp.dappnode.eth";
  const originalRepoDir = params.REPO_DIR;
  let reconnectDocker: () => void;
  let testDir: string;
  let callsPath: string;
  /** State of the containers of the package with the legacy dns, by service name */
  let legacyStates: Record<string, string>;

  beforeEach(() => {
    reconnectDocker = disconnectDocker();
    // Fake docker binary that only logs its arguments
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-dns-"));
    callsPath = path.join(testDir, "calls");
    fs.writeFileSync(callsPath, "");
    fs.writeFileSync(path.join(testDir, "docker"), `#!/bin/sh\necho "$@" >> ${callsPath}\n`, { mode: 0o755 });
    process.env.PATH = `${testDir}:${originalPath}`;

    params.REPO_DIR = path.join(testDir, "repo");
    legacyStates = { main: "running", validator: "running" };
    const composePath = getDockerComposePath(legacyDnpName, false);
    fs.mkdirSync(path.dirname(composePath), { recursive: true });
    fs.writeFileSync(
      composePath,
      "services:\n  main:\n    image: main:0.1.0\n  validator:\n    image: validator:0.1.0\n"
    );

    const mockContainer = (name: string, State = "running", Labels = {}): unknown => ({
      Id: name,
      Names: [`/${name}`],
      Image: "image:0.1.0",
      Labels,
      Ports: [],
      Mounts: [],
      State,
      Status: "",
      NetworkSettings: { Networks: {} }
    });
    Object.assign(docker, {
      listContainers: async () => [
        mockContainer(params.dappmanagerContainerName),
        mockContainer(`DAppNodePackage-${okDnpName}`),
        ...Object.entries(legacyStates).map(([serviceName, state]) =>
          mockContainer(`DAppNodePackage-${serviceName}.${legacyDnpName}`, state, {
            "dappnode.dnp.dnpName": legacyDnpName,
            "dappnode.dnp.serviceName": serviceName
          })
        )
      ],
      getContainer: (name: string) => ({
        inspect: async () => ({ HostConfig: { Dns: name.includes(okDnpName) ? [] : [params.DOCKER_LEGACY_DNS] } })
      })
    });
  });

  afterEach(() => {
    Object.assign(docker, { listContainers, getContainer });
    reconnectDocker();
    process.env.PATH = originalPath;
    params.REPO_DIR = originalRepoDir;
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  const getComposeUps = (): string[] =>
    fs
      .readFileSync(callsPath, "utf8")
      .trim()
      .split("\n")
      .map((call) => call.replace(`compose -f ${getDockerComposePath(legacyDnpName, false)} `, ""));

  it("Recreates only packages with the legacy dns and never dappmanager", async () => {
    await recreateContainersIfLegacyDns();

    expect(getComposeUps()).to.deep.equal(["up --detach"]);
  });

  it("Does not start the services that are stopped", async () => {
    legacyStates.validator = "exited";
    await recreateContainersIfLegacyDns();

    expect(getComposeUps()).to.deep.equal(["up --no-start", "up --detach main"]);
  });
});
