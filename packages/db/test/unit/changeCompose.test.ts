import "mocha";
import { expect } from "chai";
import fs from "fs";
import { docker as dockerode } from "@dappnode/dockerapi";
import { fakeDocker } from "../../../dockerApi/test/fakeDocker.js";
import { changeCompose } from "../../src/changeCompose.js";
import { pendingStarts } from "../../src/pendingStarts.js";
import { forgetServicesToStart } from "../../src/servicesToStart.js";

describe("changeCompose", () => {
  const dnpName = "change-compose.dnp.dappnode.eth";
  const serviceName = "web";
  let docker: ReturnType<typeof fakeDocker>;

  /** @param onEdit Called once the compose file is edited, and before the `up` */
  const changePort = (port: number, onEdit = (): void => undefined): Promise<void> =>
    changeCompose({
      dnpName,
      editCompose: () => {
        const compose = fs.readFileSync(docker.composePath, "utf8");
        fs.writeFileSync(docker.composePath, compose.replace(/"\d+:80"/, `"${port}:80"`));
        onEdit();
      }
    });

  beforeEach(() => {
    docker = fakeDocker({ dnpName, serviceName, settings: `ports: ["1:80"]` });
  });
  afterEach(() => {
    docker.restore();
    pendingStarts.remove(dnpName);
  });

  it("Records the services that run until they run again", async () => {
    let recorded: unknown;
    await changePort(2, () => (recorded = pendingStarts.get(dnpName)));
    expect(recorded).to.deep.include({ services: [serviceName], reason: "change" });
    expect(pendingStarts.get(dnpName)).to.equal(undefined);
  });

  it("Leaves them for later only if they can't be started with the previous file either", async () => {
    docker.failIfComposeIncludes("2:80", "port is already allocated");
    await changePort(2).catch(() => undefined);
    expect(docker.getState()).to.equal("running");
    expect(pendingStarts.get(dnpName)).to.equal(undefined);

    docker.failIfComposeIncludes(":80", "network not found");
    const error = await changePort(3).catch((e) => e);
    expect(error?.message).to.include("network not found");
    expect(pendingStarts.getInterrupted()[dnpName]?.services).to.deep.equal([serviceName]);

    // The next change starts them, although now they look like stopped by the user
    docker.failIfComposeIncludes("nothing", "");
    await changePort(4);
    expect(docker.getState()).to.equal("running");
    expect(pendingStarts.get(dnpName)).to.equal(undefined);
  });

  it("Does not start with the previous file what was stopped, also if the change starts everything", async () => {
    const { listContainers } = dockerode;
    dockerode.listContainers = (async () =>
      (await listContainers()).map((container) => ({
        ...container,
        State: "exited"
      }))) as typeof listContainers;
    docker.failIfComposeIncludes("2:80", "port is already allocated");
    const editCompose = (): void => {
      const compose = fs.readFileSync(docker.composePath, "utf8");
      fs.writeFileSync(docker.composePath, compose.replace("1:80", "2:80"));
    };
    const error = await changeCompose({ dnpName, upAll: true, editCompose }).catch((e) => e);
    expect(error?.message).to.include("port is already allocated");
    expect(docker.getState()).to.not.equal("running");
  });

  it("Keeps the record of a client change that starts meanwhile", async () => {
    const startSwitch = (): void =>
      pendingStarts.set(dnpName, { services: [serviceName], reason: "switch", newClient: "other.dnp.dappnode.eth" });
    await changePort(2, startSwitch);
    expect(pendingStarts.get(dnpName)?.reason).to.equal("switch");

    pendingStarts.remove(dnpName);
    docker.failIfComposeIncludes(":80", "network not found");
    const error = await changePort(3, startSwitch).catch((e) => e);
    expect(error?.message).to.include("network not found");
    expect(pendingStarts.get(dnpName)?.reason).to.equal("switch");
    // The client change is still in progress
    expect(pendingStarts.getInterrupted()).to.deep.equal({});
  });

  it("Leaves for later what an interrupted operation left to start, if the file could not be edited", async () => {
    pendingStarts.set(dnpName, { services: [serviceName], reason: "install" });
    pendingStarts.setInterrupted(dnpName);
    const error = await changePort(2, () => {
      throw Error("No service");
    }).catch((e) => e);
    expect(error?.message).to.equal("No service");
    expect(pendingStarts.getInterrupted()[dnpName]?.services).to.deep.equal([serviceName]);
  });

  it("Records also the stopped services if the change starts everything, until it fails", async () => {
    const { listContainers } = dockerode;
    dockerode.listContainers = (async () => {
      const [container] = await listContainers();
      const Labels = { ...container.Labels, "com.docker.compose.service": "api" };
      return [container, { ...container, Names: [`/DAppNodePackage-api.${dnpName}`], Labels, State: "exited" }];
    }) as typeof listContainers;
    fs.appendFileSync(docker.composePath, "\n  api:\n    image: api:0.1.0\n");
    docker.failIfComposeIncludes(":80", "network not found");

    let recorded: unknown;
    const editCompose = (): void => void (recorded = pendingStarts.get(dnpName));
    const error = await changeCompose({ dnpName, upAll: true, editCompose }).catch((e) => e);
    expect(error?.message).to.include("network not found");
    expect(recorded).to.deep.include({ services: [serviceName, "api"], reason: "change" });
    expect(pendingStarts.getInterrupted()[dnpName]?.services).to.deep.equal([serviceName]);
  });

  it("Records nothing if the file could not be edited, or if the user stops the package meanwhile", async () => {
    const failToEdit = (): void => {
      throw Error("No service");
    };
    const error = await changePort(2, failToEdit).catch((e) => e);
    expect(error?.message).to.equal("No service");
    expect(pendingStarts.get(dnpName)).to.equal(undefined);

    docker.failIfComposeIncludes(":80", "network not found");
    await changePort(3, () => forgetServicesToStart(dnpName)).catch(() => undefined);
    expect(pendingStarts.get(dnpName)).to.equal(undefined);
  });
});
