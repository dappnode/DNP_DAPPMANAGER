import "mocha";
import { expect } from "chai";
import { ComposeFileEditor } from "@dappnode/dockercompose";
import { fakeDocker } from "../../../../dockerApi/test/fakeDocker.js";
import { packageSetEnvironment } from "../../../src/calls/packageSetEnvironment.js";

describe("Call function: packageSetEnvironment", () => {
  const dnpName = "set-envs.dnp.dappnode.eth";
  const serviceName = "web";
  let docker: ReturnType<typeof fakeDocker>;

  const getEnvs = (): unknown => new ComposeFileEditor(dnpName, false).services()[serviceName].getEnvs();
  const setMode = (MODE: string): Promise<void> =>
    packageSetEnvironment({ dnpName, environmentByService: { [serviceName]: { MODE } } });

  beforeEach(() => {
    docker = fakeDocker({ dnpName, serviceName, settings: `environment: ["MODE=first"]` });
  });

  afterEach(() => docker.restore());

  it("Keeps the package running with the previous value if it can not start with the new one", async () => {
    docker.failIfComposeIncludes("MODE=second", "can not start");
    const error = await setMode("second").catch((e) => e);

    expect(error?.message).to.include("can not start. Reverted the change");
    expect(getEnvs()).to.deep.equal({ MODE: "first" });
    expect(docker.getState()).to.equal("running");

    await setMode("third");
    expect(getEnvs()).to.deep.equal({ MODE: "third" });
    expect(docker.getState()).to.equal("running");
  });
});
