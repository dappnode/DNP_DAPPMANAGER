import "mocha";
import { expect } from "chai";
import fs from "fs";
import path from "path";
import sinon from "sinon";
import * as db from "@dappnode/db";
import { docker } from "@dappnode/dockerapi";
import { packageRemove } from "@dappnode/installer";
import { getDockerComposePath } from "@dappnode/utils";
import { packageStartStop } from "../../../src/calls/packageStartStop.js";
import { dappnodeTools } from "../../../src/mcp/tools.js";
import { disconnectDocker } from "../../../../dockerApi/test/disconnectDocker.js";
import { dockerApiResponseContainers } from "../../../../dockerApi/test/unit/dockerApiSamples/containers.js";

describe("calls / a package that the dappmanager has to start again", () => {
  const dnpName = "start-stop-test.dnp.dappnode.eth";
  const containerName = `DAppNodePackage-${dnpName}`;
  // Its name ends the same
  const otherDnpName = `hoodi-${dnpName}`;
  const composePath = getDockerComposePath(dnpName, false);

  let reconnectDocker: () => void;
  let removed: string[];

  beforeEach(() => {
    reconnectDocker = disconnectDocker();
    removed = [];
    db.clearMainDb();
    for (const name of [dnpName, otherDnpName])
      db.pendingStarts.set(name, { services: [name], reason: "switch", newClient: "other.dnp.dappnode.eth" });
    fs.mkdirSync(path.dirname(composePath), { recursive: true });
    fs.writeFileSync(composePath, `version: "3.5"\nservices:\n  ${dnpName}:\n    image: ${dnpName}:0.1.0\n`);
    sinon.stub(docker, "listContainers").resolves([
      {
        ...dockerApiResponseContainers[0],
        Names: [`/${containerName}`],
        Labels: { "com.docker.compose.service": dnpName, "dappnode.dnp.dnpName": dnpName },
        State: "exited"
      }
    ]);
    sinon.stub(docker, "getContainer").returns({
      start: async () => undefined,
      stop: async () => undefined,
      remove: async () => removed.push(containerName)
    } as unknown as ReturnType<typeof docker.getContainer>);
  });

  afterEach(() => {
    sinon.restore();
    reconnectDocker();
    db.clearMainDb();
    fs.rmSync(path.dirname(composePath), { recursive: true, force: true });
  });

  const userActions: Record<string, () => Promise<unknown>> = {
    "started or stopped": () => packageStartStop({ dnpName }),
    "started by the agent": () => dappnodeTools["dappnode_start_package"].execute({ dnpName }),
    "stopped by the agent": () => dappnodeTools["dappnode_stop_package"].execute({ dnpName }),
    removed: () => {
      // Without a compose file the containers are removed one by one
      fs.rmSync(composePath);
      return packageRemove({ dnpName });
    }
  };
  it("is removed also if the db can't be written because the disk is full", async () => {
    const { remove } = db.pendingStarts;
    db.pendingStarts.remove = () => {
      throw Error("ENOSPC: no space left on device");
    };
    try {
      fs.rmSync(composePath);
      await packageRemove({ dnpName });
      expect(removed).to.deep.equal([containerName]);
      expect(fs.existsSync(path.dirname(composePath))).to.equal(false);
    } finally {
      db.pendingStarts.remove = remove;
    }
  });

  for (const [action, run] of Object.entries(userActions))
    it(`is not started again after it is ${action}`, async () => {
      await run();
      expect(db.pendingStarts.get(dnpName)).to.equal(undefined);
      expect(db.pendingStarts.get(otherDnpName)).to.not.equal(undefined);
    });
});
