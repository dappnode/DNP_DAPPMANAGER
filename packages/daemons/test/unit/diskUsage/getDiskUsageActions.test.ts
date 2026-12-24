import "mocha";
import { expect } from "chai";
import {
  ContainerStatus,
  getContainersToForget,
  getDiskUsageActions
} from "../../../src/diskUsage/getDiskUsageActions.js";

const GB = 1e6; // in kB
const signer = "DAppNodePackage-web3signer.web3signer.dnp.dappnode.eth";
const postgres = "DAppNodePackage-postgres.web3signer.dnp.dappnode.eth";
const geth = "DAppNodePackage-geth.dnp.dappnode.eth";

describe("daemons > diskUsage > getDiskUsageActions", () => {
  function getActions(availableGb: number, activeThresholds: string[], stopped: string[] = []): string[] {
    const { stop, rearm, startAgain } = getDiskUsageActions({
      availableKb: availableGb * GB,
      activeThresholds,
      stoppedContainers: Object.fromEntries(stopped.map((name) => [name, 1]))
    });
    return [
      ...stop.map(({ id }) => `stop ${id}`),
      ...rearm.map(({ id }) => `rearm ${id}`),
      ...(startAgain ? ["start again"] : [])
    ];
  }

  it("Stops once below 5 GB, and once more below 1 GB", () => {
    expect(getActions(4.9, [])).to.deep.equal(["stop 5 GB"]);
    expect(getActions(4.9, ["5 GB"], [geth])).to.deep.equal([]);
    expect(getActions(0.9, ["5 GB"], [geth])).to.deep.equal(["stop 1 GB"]);
    expect(getActions(0.9, [])).to.deep.equal(["stop 5 GB", "stop 1 GB"]);
    expect(getActions(0.9, ["5 GB", "1 GB"], [geth])).to.deep.equal([]);
  });

  it("Does not start the containers between 5 and 10 GB, but can stop again after 6 GB", () => {
    expect(getActions(5.5, ["5 GB"], [geth])).to.deep.equal([]);
    expect(getActions(6.1, ["5 GB"], [geth])).to.deep.equal(["rearm 5 GB"]);
    expect(getActions(9.9, [], [geth])).to.deep.equal([]);
    expect(getActions(4.9, [], [geth])).to.deep.equal(["stop 5 GB"]);
  });

  it("Starts the containers from 10 GB while there are any left to start", () => {
    expect(getActions(10, [], [geth])).to.deep.equal(["start again"]);
    expect(getActions(50, ["5 GB", "1 GB"], [geth])).to.deep.equal(["rearm 5 GB", "rearm 1 GB", "start again"]);
    expect(getActions(50, [])).to.deep.equal([]);
  });
});

describe("daemons > diskUsage > getContainersToForget", () => {
  const stoppedAt = 1000;
  const stoppedContainers = { [signer]: stoppedAt, [postgres]: stoppedAt, [geth]: stoppedAt };

  function container(
    containerName: string,
    state: string,
    startedAt: number,
    restartPolicy = "unless-stopped"
  ): ContainerStatus {
    const dnpName = containerName === geth ? "geth.dnp.dappnode.eth" : "web3signer.dnp.dappnode.eth";
    return { containerName, serviceName: "main", dnpName, state, startedAt, restartPolicy };
  }
  function getForgotten(containers: ContainerStatus[], heldStoppedDnps: string[] = []): string[] {
    return getContainersToForget({ stoppedContainers, containers, heldStoppedDnps });
  }

  it("Keeps the containers that are as the daemon left them", () => {
    expect(getForgotten([container(signer, "exited", 500), container(geth, "exited", 500)])).to.deep.equal([]);
  });

  it("Keeps the containers recreated by an update, and the ones that do not exist", () => {
    expect(getForgotten([container(geth, "created", Date.parse("0001-01-01T00:00:00Z"))])).to.deep.equal([]);
  });

  it("Forgets the whole package if any of its containers was started, also if it was stopped again", () => {
    for (const state of ["running", "restarting", "exited"])
      expect(
        getForgotten([container(signer, "exited", 500), container(postgres, state, 1001), container(geth, "exited", 1)])
      ).to.deep.equal([signer, postgres]);
  });

  it("Forgets only the container that docker starts by itself when the host restarts", () => {
    expect(
      getForgotten([container(signer, "exited", 500), container(postgres, "running", 1001, "always")])
    ).to.deep.equal([postgres]);
    // It was stopped after that, not by the host
    expect(
      getForgotten([container(signer, "exited", 500), container(postgres, "exited", 1001, "always")])
    ).to.deep.equal([signer, postgres]);
  });

  it("Forgets only the container that could not be stopped", () => {
    expect(getForgotten([container(signer, "exited", 500), container(postgres, "running", 500)])).to.deep.equal([
      postgres
    ]);
  });

  it("Forgets the packages a restore holds stopped", () => {
    const containers = [container(signer, "created", 0), container(geth, "exited", 500)];
    expect(getForgotten(containers, ["web3signer.dnp.dappnode.eth"])).to.deep.equal([signer]);
  });
});
