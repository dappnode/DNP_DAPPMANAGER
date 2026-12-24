import "mocha";
import { expect } from "chai";
import fs from "fs";
import os from "os";
import path from "path";
import { InstalledPackageDataApiReturn } from "@dappnode/types";
import { params } from "@dappnode/params";
import { ComposeEditor } from "@dappnode/dockercompose";
import { mockContainer } from "../testUtils.js";
import { setBindAndDappmanagerFirst, shouldEnsureContainers } from "../../src/dockerNetworkConfigs/index.js";
import { writeDockerNetworkConfig } from "../../src/dockerNetworkConfigs/writeDockerNetworkConfig.js";

function mockPackage(dnpName: string): InstalledPackageDataApiReturn {
  return { ...mockContainer, dnpName, containers: [{ ...mockContainer, dnpName }], updateAvailable: null };
}

describe("daemons > dockerNetworkConfigs", () => {
  describe("setBindAndDappmanagerFirst", () => {
    it("Puts bind first, dappmanager second and keeps the order of the rest", () => {
      // Same order as packagesGet(): sorted by name
      const dnpNames = [
        "besu.public.dappnode.eth",
        params.bindDnpName,
        "core.dnp.dappnode.eth",
        params.dappmanagerDnpName,
        "geth.dnp.dappnode.eth",
        "https.dnp.dappnode.eth"
      ];

      expect(setBindAndDappmanagerFirst(dnpNames.map(mockPackage)).map((pkg) => pkg.dnpName)).to.deep.equal([
        params.bindDnpName,
        params.dappmanagerDnpName,
        "besu.public.dappnode.eth",
        "core.dnp.dappnode.eth",
        "geth.dnp.dappnode.eth",
        "https.dnp.dappnode.eth"
      ]);
    });
  });

  describe("shouldEnsureContainers", () => {
    it("Does not run the dappmanager nor the core package", () => {
      expect(shouldEnsureContainers(params.dappmanagerDnpName)).to.equal(false);
      expect(shouldEnsureContainers(params.coreDnpName)).to.equal(false);
    });

    it("Runs the other packages", () => {
      expect(shouldEnsureContainers(params.bindDnpName)).to.equal(true);
      expect(shouldEnsureContainers("geth.dnp.dappnode.eth")).to.equal(true);
    });
  });

  describe("writeDockerNetworkConfig", () => {
    const originalRepoDir = params.REPO_DIR;
    let testDir: string;

    beforeEach(() => {
      testDir = fs.mkdtempSync(path.join(os.tmpdir(), "docker-network-configs-"));
      params.REPO_DIR = testDir;
    });

    afterEach(() => {
      params.REPO_DIR = originalRepoDir;
      fs.rmSync(testDir, { recursive: true, force: true });
    });

    it("Removes the legacy dns and adds the aliases in the compose file", () => {
      const dnpName = "legacy.dnp.dappnode.eth";
      const composePath = ComposeEditor.getComposePath(dnpName, false);
      fs.mkdirSync(path.dirname(composePath), { recursive: true });
      fs.writeFileSync(
        composePath,
        `
version: "3.5"
services:
  ${dnpName}:
    image: ${dnpName}:0.1.0
    container_name: DAppNodePackage-${dnpName}
    dns: ${params.DOCKER_LEGACY_DNS}
`
      );

      writeDockerNetworkConfig({ pkg: mockPackage(dnpName), networkName: params.DOCKER_PRIVATE_NETWORK_NAME });

      expect(fs.readFileSync(composePath, "utf8")).to.not.include("dns:");
      const { networks } = ComposeEditor.readFrom(composePath).services[dnpName];
      expect(networks).to.deep.equal({
        [params.DOCKER_PRIVATE_NETWORK_NAME]: { aliases: [`${dnpName}.legacy.dappnode`, "legacy.dappnode"] }
      });
    });
  });
});
