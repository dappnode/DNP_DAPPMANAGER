import "mocha";
import { expect } from "chai";
import { ComposeFileEditor } from "@dappnode/dockercompose";
import { fakeDocker } from "../../../dockerApi/test/fakeDocker.js";
import { updatePkgsWithGlobalEnvs } from "../../src/updatePkgsWithGlobalEnvs.js";

describe("updatePkgsWithGlobalEnvs", () => {
  const dnpName = "global-envs.dnp.dappnode.eth";
  const serviceName = "web";
  const envName = "_DAPPNODE_GLOBAL_TEST";
  let docker: ReturnType<typeof fakeDocker>;

  const getEnvs = (): unknown => new ComposeFileEditor(dnpName, false).services()[serviceName].getEnvs();

  beforeEach(() => {
    docker = fakeDocker({
      dnpName,
      serviceName,
      settings: `environment: ["${envName}=first"]`,
      labels: { "dappnode.dnp.default.environment": JSON.stringify([`${envName}=first`]) }
    });
  });

  const now = Date.now;
  afterEach(() => {
    Date.now = now;
    docker.restore();
  });

  it("Keeps the package running with the previous value if it can not start with the new one", async () => {
    docker.failIfComposeIncludes(`${envName}=second`, "can not start");
    await updatePkgsWithGlobalEnvs(envName, "second");

    expect(getEnvs()).to.deep.equal({ [envName]: "first" });
    expect(docker.getState()).to.equal("running");

    await updatePkgsWithGlobalEnvs(envName, "third");
    expect(getEnvs()).to.deep.equal({ [envName]: "third" });
    expect(docker.getState()).to.equal("running");
  });

  it("Tries again a value that failed only after a day", async () => {
    docker.failIfComposeIncludes(`${envName}=fourth`, "can not start");
    await updatePkgsWithGlobalEnvs(envName, "fourth");

    docker.failIfComposeIncludes("nothing", "");
    await updatePkgsWithGlobalEnvs(envName, "fourth");
    expect(getEnvs()).to.deep.equal({ [envName]: "first" });

    Date.now = () => now() + 25 * 60 * 60 * 1000;
    await updatePkgsWithGlobalEnvs(envName, "fourth");
    expect(getEnvs()).to.deep.equal({ [envName]: "fourth" });
  });
});
