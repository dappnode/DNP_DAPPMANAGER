import "mocha";
import { expect } from "chai";
import { docker } from "@dappnode/dockerapi";
import { PackageRelease } from "@dappnode/types";
import { packageInstall } from "../../../src/calls/packageInstall.js";
import { DappnodeInstaller } from "../../../src/dappnodeInstaller.js";
import { packageInstallInProgress } from "../../../src/installer/index.js";
import { disconnectDocker } from "../../../../dockerApi/test/disconnectDocker.js";

describe("Call function: packageInstall", () => {
  const dnpName = "install-flag.dnp.dappnode.eth";
  const originalListContainers = docker.listContainers;
  let reconnectDocker: () => void;

  beforeEach(() => {
    reconnectDocker = disconnectDocker();
  });

  afterEach(() => {
    docker.listContainers = originalListContainers;
    reconnectDocker();
  });

  it("Is in progress from before it reads the state and settings of the package", async () => {
    const release = {
      dnpName,
      semVersion: "0.1.0",
      // Its requirements are not checked, which also lists the packages
      isCore: true,
      signedSafe: true,
      warnings: {},
      manifest: { name: dnpName, version: "0.1.0" },
      compose: { version: "3.5", services: {} },
      imageFile: { hash: "/ipfs/Qm", source: "ipfs", size: 0 }
    } as unknown as PackageRelease;
    const dappnodeInstaller = {
      getReleasesResolved: async () => ({ state: {}, currentVersions: {}, releases: [release] })
    } as unknown as DappnodeInstaller;
    const wasInProgress: boolean[] = [];
    docker.listContainers = async () => {
      wasInProgress.push(packageInstallInProgress(dnpName));
      throw Error("docker is down");
    };

    const error = await packageInstall(dappnodeInstaller, { name: dnpName }).catch((e) => e);
    expect(error?.message).to.include("docker is down");
    expect(wasInProgress).to.deep.equal([true]);
    expect(packageInstallInProgress(dnpName)).to.equal(false);
  });
});
