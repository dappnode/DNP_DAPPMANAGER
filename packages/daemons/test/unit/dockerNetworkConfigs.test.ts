import "mocha";
import { expect } from "chai";
import fs from "fs";
import os from "os";
import path from "path";
import { InstalledPackageDataApiReturn } from "@dappnode/types";
import { params } from "@dappnode/params";
import { ComposeEditor } from "@dappnode/dockercompose";
import { mockContainer } from "../testUtils.js";
import { docker } from "@dappnode/dockerapi";
import { setBindAndDappmanagerFirst, shouldEnsureContainers } from "../../src/dockerNetworkConfigs/index.js";
import { connectPkgContainers } from "../../src/dockerNetworkConfigs/connectPkgContainers.js";
import { writeDockerNetworkConfig } from "../../src/dockerNetworkConfigs/writeDockerNetworkConfig.js";
import { disconnectDocker } from "../../../dockerApi/test/disconnectDocker.js";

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

  describe("connectPkgContainers", () => {
    const originalRepoDir = params.REPO_DIR;
    const originalGetNetwork = docker.getNetwork;
    const dnpName = "lighthouse.dnp.dappnode.eth";
    const networkName = params.DOCKER_PRIVATE_NETWORK_NAME;
    const services = ["beacon-chain", "validator"];
    const pkg: InstalledPackageDataApiReturn = {
      ...mockPackage(dnpName),
      containers: services.map((serviceName) => ({
        ...mockContainer,
        dnpName,
        serviceName,
        containerName: `DAppNodePackage-${serviceName}.${dnpName}`
      }))
    };
    let reconnectDocker: () => void;
    let testDir: string;
    let connectCalls: { Container: string; EndpointConfig: { Aliases: string[] } }[];

    /** Fake network that records the containers connected to it */
    function mockNetwork(connectedContainers: string[]): void {
      docker.getNetwork = ((id: string) => ({
        id,
        inspect: async () => ({
          Containers: Object.fromEntries(connectedContainers.map((Name, i) => [`id-${i}`, { Name }]))
        }),
        connect: async (options: (typeof connectCalls)[0]) => {
          connectCalls.push(options);
        }
      })) as unknown as typeof docker.getNetwork;
    }

    beforeEach(() => {
      connectCalls = [];
      reconnectDocker = disconnectDocker();
      testDir = fs.mkdtempSync(path.join(os.tmpdir(), "docker-network-configs-"));
      params.REPO_DIR = testDir;
      const composePath = ComposeEditor.getComposePath(dnpName, false);
      fs.mkdirSync(path.dirname(composePath), { recursive: true });
      fs.writeFileSync(
        composePath,
        `
version: "3.5"
services:
  beacon-chain:
    image: beacon-chain.${dnpName}:0.1.0
    container_name: DAppNodePackage-beacon-chain.${dnpName}
    networks:
      ${networkName}:
        aliases:
          - beacon-chain.lighthouse.dappnode
          - beacon-chain.mainnet.dncore.dappnode
      mainnet_network:
        aliases:
          - beacon-chain.mainnet.staker.dappnode
  validator:
    image: validator.${dnpName}:0.1.0
    container_name: DAppNodePackage-validator.${dnpName}
    networks:
      - ${networkName}
networks:
  ${networkName}:
    external: true
  mainnet_network:
    external: true
`
      );
    });

    afterEach(() => {
      docker.getNetwork = originalGetNetwork;
      reconnectDocker();
      params.REPO_DIR = originalRepoDir;
      fs.rmSync(testDir, { recursive: true, force: true });
    });

    it("Connects a disconnected container with all the aliases it has in the compose file", async () => {
      mockNetwork([]);
      await connectPkgContainers({ pkg, networkName, bindIp: params.BIND_IP });

      expect(connectCalls).to.deep.equal([
        {
          Container: `DAppNodePackage-beacon-chain.${dnpName}`,
          EndpointConfig: {
            Aliases: ["beacon-chain", "beacon-chain.lighthouse.dappnode", "beacon-chain.mainnet.dncore.dappnode"]
          }
        },
        {
          Container: `DAppNodePackage-validator.${dnpName}`,
          EndpointConfig: { Aliases: ["validator", "validator.lighthouse.dappnode"] }
        }
      ]);
    });

    it("Uses the aliases that the compose file has when the container is connected", async () => {
      mockNetwork([]);
      const network = docker.getNetwork(networkName);
      const composePath = ComposeEditor.getComposePath(dnpName, false);
      docker.getNetwork = () =>
        Object.assign(network, {
          // The package is deselected in Stakers while the network is inspected
          inspect: async () => {
            const compose = fs.readFileSync(composePath, "utf8");
            fs.writeFileSync(composePath, compose.replace("          - beacon-chain.mainnet.dncore.dappnode\n", ""));
            return { Containers: {} };
          }
        });
      await connectPkgContainers({ pkg, networkName, bindIp: params.BIND_IP });

      expect(connectCalls[0].EndpointConfig.Aliases).to.deep.equal([
        "beacon-chain",
        "beacon-chain.lighthouse.dappnode"
      ]);
    });

    it("Does not touch a container that is already connected", async () => {
      mockNetwork(pkg.containers.map((container) => container.containerName));
      await connectPkgContainers({ pkg, networkName, bindIp: params.BIND_IP });

      expect(connectCalls).to.deep.equal([]);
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
