import "mocha";
import { expect } from "chai";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import * as db from "@dappnode/db";
import { flagPackagesAreInstalling, flagPackagesAreNotInstalling } from "@dappnode/installer";
import { notifications } from "@dappnode/notifications";
import { params } from "@dappnode/params";
import { getDockerComposePathSmart } from "@dappnode/utils";
import { withComposeLock } from "@dappnode/dockerapi";
import { flagStakerConfigChange } from "@dappnode/stakers";
import { InstalledPackageData, Network, NotificationPayload, Status } from "@dappnode/types";
import { monitorDiskUsage } from "../../../src/diskUsage/index.js";
import { isPaused } from "../../../src/stakingClientsHealth/index.js";
import { mockContainer, mockDnp } from "../../testUtils.js";
import { disconnectDocker } from "../../../../dockerApi/test/disconnectDocker.js";

const fakeDockerPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "fakeDocker.mjs");

const signerDnp = "web3signer.dnp.dappnode.eth";
const gethDnp = "geth.dnp.dappnode.eth";
const signer = `DAppNodePackage-web3signer.${signerDnp}`;
const postgres = `DAppNodePackage-postgres.${signerDnp}`;
const flyway = `DAppNodePackage-flyway.${signerDnp}`;
const geth = `DAppNodePackage-${gethDnp}`;
const ipfs = "DAppNodeCore-ipfs.dnp.dappnode.eth";
const dappmanager = "DAppNodeCore-dappmanager.dnp.dappnode.eth";

interface FakeContainer {
  state: string;
  startedAt: string;
  dnpName: string;
  service?: string;
  /** Services, as in the compose file */
  dependsOn?: string[];
  runsOnce?: boolean;
  needs?: string;
  cannotStart?: boolean;
  cannotStop?: boolean;
}

describe("daemons > diskUsage > monitorDiskUsage", function () {
  this.timeout(20 * 1000);

  const originalPath = process.env.PATH;
  const now = Date.now;
  const originalSendNotification = notifications.sendNotification;
  const originalSetStopped = db.diskUsageStoppedContainers.set;
  const originalGetStopped = db.diskUsageStoppedContainers.get;
  let reconnectDocker: () => void;
  let testDir: string;
  let sent: NotificationPayload[];

  function container(dnpName: string, state = "running"): FakeContainer {
    return { state, startedAt: "2020-01-01T00:00:00.123456789Z", dnpName };
  }
  function getContainers(): Record<string, FakeContainer> {
    return JSON.parse(fs.readFileSync(path.join(testDir, "containers.json"), "utf8"));
  }
  function editContainers(edit: (containers: Record<string, FakeContainer>) => void): void {
    const containers = getContainers();
    edit(containers);
    fs.writeFileSync(path.join(testDir, "containers.json"), JSON.stringify(containers));
  }
  function userStarts(containerName: string): void {
    editContainers((containers) => {
      containers[containerName].state = "running";
      containers[containerName].startedAt = new Date(Date.now() + 1).toISOString();
    });
  }
  function getRunning(): string[] {
    return Object.entries(getContainers())
      .filter(([, { state }]) => state === "running")
      .map(([name]) => name);
  }
  function getStartCalls(): string[] {
    const calls = fs.readFileSync(path.join(testDir, "calls.txt"), "utf8").split("\n");
    return calls.filter((call) => call.startsWith("start ")).map((call) => call.replace("start ", ""));
  }
  async function checkWith(availableGb: number): Promise<void> {
    const df = `#!/bin/sh\necho "Filesystem 1K-blocks Used Available"\necho "/dev/sda1 1 1 ${availableGb * 1e6}"\n`;
    fs.writeFileSync(path.join(testDir, "df"), df, { mode: 0o755 });
    await monitorDiskUsage();
  }

  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), "disk-usage-"));
    fs.writeFileSync(path.join(testDir, "package.json"), JSON.stringify({ type: "module" }));
    fs.copyFileSync(fakeDockerPath, path.join(testDir, "docker"));
    fs.chmodSync(path.join(testDir, "docker"), 0o755);
    fs.writeFileSync(path.join(testDir, "calls.txt"), "");
    fs.writeFileSync(
      path.join(testDir, "containers.json"),
      JSON.stringify({
        [signer]: { ...container(signerDnp), service: "web3signer", dependsOn: ["flyway"] },
        [postgres]: { ...container(signerDnp), service: "postgres" },
        [flyway]: { ...container(signerDnp, "exited"), service: "flyway", dependsOn: ["postgres"], runsOnce: true },
        [geth]: container(gethDnp),
        [ipfs]: container("ipfs.dnp.dappnode.eth"),
        [dappmanager]: container(params.dappmanagerDnpName)
      })
    );
    process.env.PATH = `${testDir}:${originalPath}`;
    reconnectDocker = disconnectDocker();
    process.env.TEST_RECORD_PATH = params.DB_MAIN_PATH;
    sent = [];
    notifications.sendNotification = async (payload) => {
      sent.push(payload);
    };
    db.clearCacheDb();
    db.clearMainDb();
  });

  afterEach(() => {
    process.env.PATH = originalPath;
    reconnectDocker();
    delete process.env.TEST_RECORD_PATH;
    Date.now = now;
    notifications.sendNotification = originalSendNotification;
    db.diskUsageStoppedContainers.set = originalSetStopped;
    db.diskUsageStoppedContainers.get = originalGetStopped;
    db.clearCacheDb();
    db.clearMainDb();
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  it("Stops once below 5 GB, does nothing until 10 GB, and then starts once what it stopped", async () => {
    await checkWith(4);
    expect(getRunning()).to.deep.equal([ipfs, dappmanager]);
    expect(sent).to.have.length(1);
    expect(sent[0].body).to.include("started again automatically once there are 10 GB available");
    expect(sent[0].body).to.include("on another machine, first remove the package from this one");

    for (const availableGb of [4, 5.5, 7, 9.9]) await checkWith(availableGb);
    expect(getRunning()).to.deep.equal([ipfs, dappmanager]);
    expect(sent).to.have.length(1);

    for (const availableGb of [10, 10, 50]) await checkWith(availableGb);
    expect(getRunning()).to.deep.equal([signer, postgres, geth, ipfs, dappmanager]);
    expect(getStartCalls()).to.have.members([signer, postgres, geth]);
    expect(sent).to.have.length(2);
    expect(sent[1].status).to.equal(Status.resolved);
    expect(sent[1].correlationId).to.equal(sent[0].correlationId);
    expect(sent[1].body).to.include(" - Web3signer\n - Geth");
  });

  it("Starts also the ipfs package if it was stopped below 1 GB", async () => {
    await checkWith(4);
    await checkWith(0.5);
    expect(getRunning()).to.deep.equal([dappmanager]);
    await checkWith(20);
    expect(getRunning()).to.deep.equal([signer, postgres, geth, ipfs, dappmanager]);
  });

  it("Records the containers before stopping them, in case the dappmanager restarts meanwhile", async () => {
    const recordedWhileRunning: string[][] = [];
    db.diskUsageStoppedContainers.set = (stopped) => {
      if (getRunning().includes(geth)) recordedWhileRunning.push(Object.keys(stopped));
      originalSetStopped(stopped);
    };
    await checkWith(4);
    expect(recordedWhileRunning).to.deep.equal([[signer, postgres, geth]]);
  });

  it("Stops the containers if they cannot be recorded, and asks the user to start them", async () => {
    db.diskUsageStoppedContainers.set = () => {
      throw Error("ENOSPC: no space left on device");
    };
    await checkWith(4);
    expect(getRunning()).to.deep.equal([ipfs, dappmanager]);
    expect(sent).to.have.length(1);
    expect(sent[0].body).to.include("free up enough disk space and start them again");
  });

  it("Stops the containers if the record can't be read", async () => {
    db.diskUsageStoppedContainers.get = () => {
      throw Error("Unexpected token in JSON");
    };
    await checkWith(4);
    expect(getRunning()).to.deep.equal([ipfs, dappmanager]);
  });

  it("Does not start a package that must stay stopped since it was stopping the containers", async () => {
    db.diskUsageStoppedContainers.set = (stopped) => {
      db.diskUsageStoppedContainers.set = originalSetStopped;
      originalSetStopped(stopped);
      // While `docker stop` runs
      setImmediate(() => db.forgetServicesToStart(signerDnp));
    };
    await checkWith(4);
    expect(getRunning()).to.deep.equal([ipfs, dappmanager]);
    expect(Object.keys(db.diskUsageStoppedContainers.get())).to.deep.equal([geth]);
    await checkWith(10);
    expect(getStartCalls()).to.deep.equal([geth]);
  });

  it("Starts a package that had to stay stopped only for a while, while it was stopping the containers", async () => {
    db.diskUsageStoppedContainers.set = (stopped) => {
      db.diskUsageStoppedContainers.set = originalSetStopped;
      originalSetStopped(stopped);
      // An operation that fails while `docker stop` runs
      setImmediate(() => db.undoForgetServicesToStart(db.forgetServicesToStart(signerDnp)));
    };
    await checkWith(4);
    expect(Object.keys(db.diskUsageStoppedContainers.get())).to.have.members([signer, postgres, geth]);
    await checkWith(10);
    expect(getRunning()).to.include.members([signer, postgres, geth]);
  });

  it("Starts what it stopped if other containers could not be stopped", async () => {
    editContainers((containers) => (containers[geth].cannotStop = true));
    await checkWith(4);
    expect(getRunning()).to.deep.equal([geth, ipfs, dappmanager]);
    await checkWith(4);
    await checkWith(10);
    expect(getStartCalls()).to.have.members([signer, postgres]);
  });

  it("Does not start a package the user started, stopped again or removed", async () => {
    await checkWith(4);
    userStarts(postgres);
    await checkWith(7);
    editContainers((containers) => {
      containers[postgres].state = "exited";
      delete containers[geth];
    });
    await checkWith(10);
    expect(getStartCalls()).to.deep.equal([]);
    expect(sent).to.have.length(1);
    expect(db.diskUsageStoppedContainers.get()).to.deep.equal({});
  });

  it("Notices what the user started also if an update recreates it before there is enough space", async () => {
    await checkWith(4);
    userStarts(geth);
    await checkWith(7);
    editContainers(
      (containers) => (containers[geth] = { ...container(gethDnp, "created"), startedAt: "0001-01-01T00:00:00Z" })
    );
    await checkWith(10);
    expect(getStartCalls()).to.have.members([signer, postgres]);
  });

  it("Starts what it stopped in several times", async () => {
    await checkWith(4);
    await checkWith(7);
    userStarts(geth);
    await checkWith(7);
    await checkWith(4);
    expect(getRunning()).to.deep.equal([ipfs, dappmanager]);
    await checkWith(10);
    expect(getStartCalls()).to.have.members([signer, postgres, geth]);
  });

  it("Continues if the dappmanager restarted while it was starting the containers", async () => {
    await checkWith(4);
    // The record no longer has the container that was started
    db.forgetDiskUsageStoppedContainers([postgres]);
    userStarts(postgres);
    await checkWith(10);
    expect(getStartCalls()).to.have.members([signer, geth]);
  });

  it("Tries again a container that needs another one running, and reports the ones that fail", async () => {
    editContainers((containers) => {
      containers[signer].needs = postgres;
      containers[geth].cannotStart = true;
    });
    await checkWith(4);
    await checkWith(10);
    await checkWith(10);
    expect(getRunning()).to.deep.equal([signer, postgres, ipfs, dappmanager]);
    expect(sent).to.have.length(2);
    const [started, failed] = sent[1].body.split("could not be started");
    expect(started).to.include(" - Web3signer").and.not.include(" - Geth");
    expect(failed).to.include(" - Geth").and.not.include(" - Web3signer");
  });

  it("Waits while one of the packages is being updated, or a staking client changed", async () => {
    await checkWith(4);
    flagPackagesAreInstalling([gethDnp]);
    // No matter how long the update takes
    Date.now = () => now() + 60 * 60 * 1000;
    await checkWith(10);
    Date.now = now;
    flagPackagesAreNotInstalling([gethDnp]);
    const flagChangeEnded = flagStakerConfigChange(Network.Hoodi);
    await checkWith(10);
    flagChangeEnded();
    expect(getStartCalls()).to.deep.equal([]);
    await checkWith(10);
    expect(getStartCalls()).to.have.members([signer, postgres, geth]);
  });

  it("Waits while another operation of the package is in progress", async () => {
    await checkWith(4);
    await withComposeLock(getDockerComposePathSmart(gethDnp), () => checkWith(10));
    expect(getStartCalls()).to.have.members([signer, postgres]);
    await checkWith(10);
    expect(getStartCalls()).to.have.members([signer, postgres, geth]);
  });

  it("Removes each container from the record before it starts it", async () => {
    await checkWith(4);
    // One of the packages with docker compose, see below
    editContainers((containers) => (containers[signer].state = "created"));
    await checkWith(10);
    expect(getRunning()).to.include.members([signer, postgres, geth]);
    expect(fs.readFileSync(path.join(testDir, "calls.txt"), "utf8")).to.not.include("started while recorded");
  });

  it("Starts first the services that an update has recreated and must run before the others", async () => {
    const brain = `DAppNodePackage-brain.${signerDnp}`;
    editContainers((containers) => {
      containers[brain] = { ...container(signerDnp, "exited"), service: "brain" };
    });
    await checkWith(4);
    editContainers((containers) => {
      for (const name of [signer, postgres, flyway, brain])
        Object.assign(containers[name], { state: "created", startedAt: "0001-01-01T00:00:00Z" });
    });
    await checkWith(10);
    const containers = getContainers();
    expect([signer, postgres].map((name) => containers[name].state)).to.deep.equal(["running", "running"]);
    expect(containers[flyway].state).to.equal("exited");
    // The user had stopped it before
    expect(containers[brain].state).to.equal("created");
    expect(sent[1].body).to.include(" - Web3signer\n - Geth");
  });

  it("Starts what it stopped also if the user clears the cache", async () => {
    await checkWith(4);
    db.clearCacheDb();
    await checkWith(4);
    expect(sent[1].body).to.include("started again automatically");
    await checkWith(20);
    expect(getRunning()).to.deep.equal([signer, postgres, geth, ipfs, dappmanager]);
  });

  it("Pauses the staking client alerts until the containers are started or the user handles them", async () => {
    const client = { network: Network.Mainnet, role: "execution" as const, dnpName: gethDnp };
    const dnp: InstalledPackageData = {
      ...mockDnp,
      dnpName: gethDnp,
      containers: [{ ...mockContainer, dnpName: gethDnp, containerName: geth, running: false, state: "exited" }]
    };
    expect(isPaused(client, dnp)).to.equal(false);
    await checkWith(4);
    expect(isPaused(client, dnp)).to.equal(true);
    await checkWith(7);
    expect(isPaused(client, dnp)).to.equal(true);
    userStarts(geth);
    await checkWith(7);
    expect(isPaused(client, dnp)).to.equal(false);
  });
});
