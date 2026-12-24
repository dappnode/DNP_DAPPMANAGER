import "mocha";
import { expect } from "chai";
import { ComposeFileEditor } from "@dappnode/dockercompose";
import { PortProtocol } from "@dappnode/types";
import { fakeDocker } from "../../../../dockerApi/test/fakeDocker.js";
import { packageSetPortMappings } from "../../../src/calls/packageSetPortMappings.js";

describe("Call function: packageSetPortMappings", () => {
  const dnpName = "set-ports.dnp.dappnode.eth";
  const serviceName = "web";
  let docker: ReturnType<typeof fakeDocker>;

  const getPorts = (): string[] | undefined =>
    new ComposeFileEditor(dnpName, false).compose.services[serviceName].ports;
  const setHostPort = (host: number): Promise<void> =>
    packageSetPortMappings({
      dnpName,
      portMappingsByService: { [serviceName]: [{ host, container: 80, protocol: PortProtocol.TCP }] }
    });

  beforeEach(() => {
    docker = fakeDocker({ dnpName, serviceName, settings: `ports: ["8080:80"]` });
  });

  afterEach(() => docker.restore());

  it("Keeps the package running with the previous port if the new one is used by a process of the host", async () => {
    docker.failIfComposeIncludes("443:80", "failed to bind host port 0.0.0.0:443/tcp: address already in use");
    const error = await setHostPort(443).catch((e) => e);

    expect(error?.message).to.include("443/tcp: address already in use. Reverted the change");
    expect(getPorts()).to.deep.equal(["8080:80"]);
    expect(docker.getState()).to.equal("running");

    await setHostPort(8081);
    expect(getPorts()).to.deep.equal(["8081:80"]);
    expect(docker.getState()).to.equal("running");
  });

  it("Keeps the package running with the previous port if the new one is used by a container", async () => {
    docker.failIfComposeIncludes("443:80", "Bind for 0.0.0.0:443 failed: port is already allocated");
    const error = await setHostPort(443).catch((e) => e);

    expect(error?.message).to.equal("Port 443 is already mapped. Reverted the change");
    expect(getPorts()).to.deep.equal(["8080:80"]);
    expect(docker.getState()).to.equal("running");
  });

  it("Tells that the package is stopped if it can not start with the previous port either", async () => {
    docker.failIfComposeIncludes(":80", "Bind for 0.0.0.0:443 failed: port is already allocated");
    const error = await setHostPort(443).catch((e) => e);

    expect(error?.message).to.include("Port 443 is already mapped. Reverted the change, but the package could not be");
    expect(getPorts()).to.deep.equal(["8080:80"]);
    expect(docker.getState()).to.equal("created");
  });
});
