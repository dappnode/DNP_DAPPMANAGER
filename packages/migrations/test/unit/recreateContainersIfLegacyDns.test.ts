import { expect } from "chai";
import fs from "fs";
import os from "os";
import path from "path";
import { docker } from "@dappnode/dockerapi";
import { params } from "@dappnode/params";
import { getDockerComposePath } from "@dappnode/utils";
import { recreateContainersIfLegacyDns } from "../../src/recreateContainersIfLegacyDns.js";

describe("recreateContainersIfLegacyDns", () => {
  const { listContainers, getContainer } = docker;
  const originalPath = process.env.PATH;
  const legacyDnpName = "legacy.dnp.dappnode.eth";
  const okDnpName = "ok.dnp.dappnode.eth";
  let testDir: string;
  let callsPath: string;

  beforeEach(() => {
    // Fake docker binary that only logs its arguments
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-dns-"));
    callsPath = path.join(testDir, "calls");
    fs.writeFileSync(callsPath, "");
    fs.writeFileSync(path.join(testDir, "docker"), `#!/bin/sh\necho "$@" >> ${callsPath}\n`, { mode: 0o755 });
    process.env.PATH = `${testDir}:${originalPath}`;

    const dnsByContainer: Record<string, string[]> = {
      [params.dappmanagerContainerName]: [params.DOCKER_LEGACY_DNS],
      [`DAppNodePackage-${legacyDnpName}`]: [params.DOCKER_LEGACY_DNS],
      [`DAppNodePackage-${okDnpName}`]: []
    };
    const containers = Object.keys(dnsByContainer).map((name) => ({
      Id: name,
      Names: [`/${name}`],
      Image: "image:0.1.0",
      Labels: {},
      Ports: [],
      Mounts: [],
      State: "running",
      Status: "Up",
      NetworkSettings: { Networks: {} }
    }));
    Object.assign(docker, {
      listContainers: async () => containers,
      getContainer: (name: string) => ({ inspect: async () => ({ HostConfig: { Dns: dnsByContainer[name] } }) })
    });
  });

  afterEach(() => {
    Object.assign(docker, { listContainers, getContainer });
    process.env.PATH = originalPath;
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  it("Recreates only packages with the legacy dns and never dappmanager", async () => {
    await recreateContainersIfLegacyDns();

    const composeUps = fs.readFileSync(callsPath, "utf8").trim().split("\n");
    expect(composeUps).to.deep.equal([`compose -f ${getDockerComposePath(legacyDnpName, false)} up --detach`]);
  });
});
