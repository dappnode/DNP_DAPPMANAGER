import { expect } from "chai";
import fs from "fs";
import os from "os";
import path from "path";
import { docker, withComposeLock } from "@dappnode/dockerapi";
import { ComposeFileEditor } from "@dappnode/dockercompose";
import { params } from "@dappnode/params";
import {
  ConsensusClientHoodi,
  ConsensusClientLukso,
  ConsensusClientMainnet,
  ConsensusClientSepolia,
  getContainerName
} from "@dappnode/types";
import { getDockerComposePath } from "@dappnode/utils";
import { setPrysmValidatorRestartPolicy } from "../../src/setPrysmValidatorRestartPolicy.js";
import { disconnectDocker } from "../../../dockerApi/test/disconnectDocker.js";

const services = ["beacon-chain", "validator"];

describe("setPrysmValidatorRestartPolicy", () => {
  const { listContainers, getContainer } = docker;
  const originalRepoDir = params.REPO_DIR;
  let reconnectDocker: () => void;
  let testDir: string;
  let policies: Record<string, string>;
  /** Every change done through the docker API, there must be only policy updates */
  let dockerCalls: string[];
  let failingInspect: string | null;

  const containerName = (dnpName: string, serviceName: string): string =>
    getContainerName({ dnpName, serviceName, isCore: false });
  const composeText = (dnpName: string): string => fs.readFileSync(getDockerComposePath(dnpName, false), "utf8");
  const composePolicy = (dnpName: string, serviceName: string): string | undefined =>
    new ComposeFileEditor(dnpName, false).compose.services[serviceName].restart;

  /** Installs a package with this policy in all its services, in the compose file and in the containers */
  function install(dnpName: string, policy: string): void {
    const composePath = getDockerComposePath(dnpName, false);
    fs.mkdirSync(path.dirname(composePath), { recursive: true });
    const serviceLines = services.flatMap((serviceName) => [
      `  ${serviceName}:`,
      `    image: ${serviceName}.${dnpName}:0.1.0`,
      `    container_name: ${containerName(dnpName, serviceName)}`,
      `    restart: ${policy}`
    ]);
    fs.writeFileSync(composePath, ['version: "3.5"', "services:", ...serviceLines, ""].join("\n"));
    for (const serviceName of services) policies[containerName(dnpName, serviceName)] = policy;
  }

  beforeEach(() => {
    reconnectDocker = disconnectDocker();
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), "prysm-restart-"));
    params.REPO_DIR = testDir;
    policies = {};
    dockerCalls = [];
    failingInspect = null;

    Object.assign(docker, {
      listContainers: async () =>
        Object.keys(policies).map((name) => ({
          Id: name,
          Names: [`/${name}`],
          Image: "image:0.1.0",
          Labels: { "com.docker.compose.service": services.find((service) => name.includes(`-${service}.`)) },
          Ports: [],
          Mounts: [],
          State: "running",
          Status: "Up",
          NetworkSettings: { Networks: {} }
        })),
      getContainer: (name: string) => ({
        inspect: async () => {
          if (name === failingInspect) throw Error("inspect error");
          return { HostConfig: { RestartPolicy: { Name: policies[name], MaximumRetryCount: 0 } } };
        },
        update: async (options: { RestartPolicy: { Name: string } }) => {
          dockerCalls.push(`${name} ${JSON.stringify(options)}`);
          policies[name] = options.RestartPolicy.Name;
        }
      })
    });
  });

  afterEach(() => {
    Object.assign(docker, { listContainers, getContainer });
    reconnectDocker();
    params.REPO_DIR = originalRepoDir;
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  for (const dnpName of [ConsensusClientMainnet.Prysm, ConsensusClientHoodi.Prysm, ConsensusClientLukso.Prysm]) {
    it(`sets the policy of the validator of ${dnpName}, and of no other service`, async () => {
      install(dnpName, "on-failure");

      await setPrysmValidatorRestartPolicy();

      expect(dockerCalls).to.deep.equal([
        `${containerName(dnpName, "validator")} {"RestartPolicy":{"Name":"unless-stopped"}}`
      ]);
      expect(composePolicy(dnpName, "validator")).to.equal("unless-stopped");
      expect(composePolicy(dnpName, "beacon-chain")).to.equal("on-failure");
    });
  }

  it("changes nothing in a second run", async () => {
    install(ConsensusClientMainnet.Prysm, "on-failure");
    await setPrysmValidatorRestartPolicy();
    expect(dockerCalls).to.have.length(1);
    const composeAfterFirstRun = composeText(ConsensusClientMainnet.Prysm);
    const { ino } = fs.statSync(getDockerComposePath(ConsensusClientMainnet.Prysm, false));

    await setPrysmValidatorRestartPolicy();

    expect(dockerCalls).to.have.length(1);
    expect(composeText(ConsensusClientMainnet.Prysm)).to.equal(composeAfterFirstRun);
    // Each write replaces the file
    expect(fs.statSync(getDockerComposePath(ConsensusClientMainnet.Prysm, false)).ino).to.equal(ino);
  });

  it("does not touch Prysm on Sepolia nor other clients", async () => {
    const dnpNames = [ConsensusClientSepolia.Prysm, ConsensusClientMainnet.Lighthouse, ConsensusClientHoodi.Teku];
    // Installed next to a package that is changed
    install(ConsensusClientMainnet.Prysm, "on-failure");
    for (const dnpName of dnpNames) install(dnpName, "on-failure");
    const composesBefore = dnpNames.map(composeText);

    await setPrysmValidatorRestartPolicy();

    expect(dockerCalls).to.have.length(1);
    expect(dnpNames.map(composeText)).to.deep.equal(composesBefore);
  });

  for (const policy of ["always", "unless-stopped", '"no"']) {
    it(`keeps the policy ${policy}`, async () => {
      install(ConsensusClientMainnet.Prysm, policy);
      const composeBefore = composeText(ConsensusClientMainnet.Prysm);

      await setPrysmValidatorRestartPolicy();

      expect(dockerCalls).to.deep.equal([]);
      expect(composeText(ConsensusClientMainnet.Prysm)).to.equal(composeBefore);
    });
  }

  it("sets the policy where it is missing, if only the container or the compose file has it", async () => {
    install(ConsensusClientMainnet.Prysm, "unless-stopped");
    policies[containerName(ConsensusClientMainnet.Prysm, "validator")] = "on-failure";
    install(ConsensusClientHoodi.Prysm, "on-failure");
    policies[containerName(ConsensusClientHoodi.Prysm, "validator")] = "unless-stopped";

    await setPrysmValidatorRestartPolicy();

    expect(dockerCalls).to.have.length(1);
    expect(policies[containerName(ConsensusClientMainnet.Prysm, "validator")]).to.equal("unless-stopped");
    expect(composePolicy(ConsensusClientHoodi.Prysm, "validator")).to.equal("unless-stopped");
  });

  it("continues with the other packages if one fails", async () => {
    install(ConsensusClientMainnet.Prysm, "on-failure");
    install(ConsensusClientHoodi.Prysm, "on-failure");
    failingInspect = containerName(ConsensusClientMainnet.Prysm, "validator");

    await setPrysmValidatorRestartPolicy();

    expect(policies[containerName(ConsensusClientHoodi.Prysm, "validator")]).to.equal("unless-stopped");
  });

  it("waits for the operation in progress for the package", async () => {
    install(ConsensusClientMainnet.Prysm, "on-failure");
    let finishOperation = (): void => {};
    const operation = withComposeLock(
      getDockerComposePath(ConsensusClientMainnet.Prysm, false),
      () => new Promise<void>((resolve) => (finishOperation = resolve))
    );

    const migration = setPrysmValidatorRestartPolicy();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(dockerCalls).to.deep.equal([]);

    finishOperation();
    await Promise.all([operation, migration]);
    expect(dockerCalls).to.have.length(1);
  });
});
