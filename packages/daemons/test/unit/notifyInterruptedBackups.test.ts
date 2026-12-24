import "mocha";
import { expect } from "chai";
import * as db from "@dappnode/db";
import { docker } from "@dappnode/dockerapi";
import { notifications } from "@dappnode/notifications";
import { NotificationPayload, Priority } from "@dappnode/types";
import { notifyInterruptedBackups } from "../../src/dockerNetworkConfigs/notifyInterruptedBackups.js";
import { disconnectDocker } from "../../../dockerApi/test/disconnectDocker.js";

describe("daemons > notifyInterruptedBackups", () => {
  const { listContainers } = docker;
  const { sendNotification, notificationsPackageStatus } = notifications;
  const web3signer = "web3signer.dnp.dappnode.eth";
  const ssv = "ssv.dnp.dappnode.eth";
  const nextcloud = "nextcloud.dnp.dappnode.eth";
  let reconnectDocker: () => void;
  let sent: NotificationPayload[];
  let isNotifierRunning: boolean;

  /** @param states Of the service of each package */
  function mockContainers(states: Record<string, string>): void {
    docker.listContainers = (async () =>
      Object.entries(states).map(([dnpName, State]) => ({
        Id: dnpName,
        Names: [`/DAppNodePackage-${dnpName}`],
        Image: "image:0.1.0",
        Labels: { "dappnode.dnp.dnpName": dnpName, "dappnode.dnp.serviceName": dnpName },
        Ports: [],
        Mounts: [],
        State,
        Status: ""
      }))) as unknown as typeof docker.listContainers;
  }

  /** An operation of the previous run of the dappmanager */
  function setInterrupted(operation: Omit<db.BackupInProgress, "runId">): void {
    db.backupsInProgress.set("id", { ...operation, runId: "previous" });
  }

  beforeEach(() => {
    db.clearMainDb();
    reconnectDocker = disconnectDocker();
    sent = [];
    isNotifierRunning = true;
    notifications.sendNotification = async (payload) => {
      sent.push(payload);
    };
    notifications.notificationsPackageStatus = async () =>
      ({ isNotifierRunning }) as Awaited<ReturnType<typeof notificationsPackageStatus>>;
  });

  afterEach(() => {
    docker.listContainers = listContainers;
    Object.assign(notifications, { sendNotification, notificationsPackageStatus });
    reconnectDocker();
    db.clearMainDb();
  });

  it("Tells once which validators an interrupted backup left stopped", async () => {
    mockContainers({ [web3signer]: "exited", [ssv]: "running", [nextcloud]: "exited" });
    setInterrupted({ type: "moving-backup", dnpNames: [web3signer, ssv], isValidator: true });
    await notifyInterruptedBackups();
    await notifyInterruptedBackups();

    expect(sent).to.have.length(1);
    expect(sent[0]).to.include({ title: "Full backup interrupted", priority: Priority.critical });
    expect(sent[0].body).to.include("Left stopped:\n - Web3signer\n\nRunning:\n - Ssv").and.not.include("Nextcloud");
  });

  it("Is only critical if a validator stays stopped", async () => {
    for (const { isValidator, state, priority, text } of [
      { isValidator: false, state: "exited", priority: Priority.high, text: "Left stopped:\n - Nextcloud" },
      { isValidator: true, state: "running", priority: Priority.high, text: "Running:\n - Nextcloud" },
      { isValidator: true, state: "exited", priority: Priority.critical, text: "Left stopped:\n - Nextcloud" }
    ]) {
      sent = [];
      mockContainers({ [nextcloud]: state });
      setInterrupted({ type: "restore", dnpNames: [nextcloud], isValidator });
      await notifyInterruptedBackups();
      expect(sent).to.have.length(1);
      expect(sent[0]).to.include({ title: "Restore of Nextcloud interrupted", priority });
      expect(sent[0].body).to.include(text);
    }
  });

  it("Tells it later if the notifier does not run or the notification can't be sent", async () => {
    mockContainers({ [nextcloud]: "exited" });
    setInterrupted({ type: "restore", dnpNames: [nextcloud], isValidator: false });
    isNotifierRunning = false;
    await notifyInterruptedBackups();
    expect(sent).to.have.length(0);

    isNotifierRunning = true;
    const { sendNotification } = notifications;
    notifications.sendNotification = async () => {
      throw Error("notifier error");
    };
    await notifyInterruptedBackups();
    notifications.sendNotification = sendNotification;
    await notifyInterruptedBackups();
    expect(sent).to.have.length(1);
  });

  it("Tells nothing of an operation in progress, that ended, or whose package was removed", async () => {
    mockContainers({ [nextcloud]: "exited" });
    const onEnd = db.backupsInProgress.add({ type: "restore", dnpNames: [nextcloud], isValidator: false });
    await notifyInterruptedBackups();
    onEnd();
    setInterrupted({ type: "restore", dnpNames: [ssv], isValidator: true });
    await notifyInterruptedBackups();

    expect(sent).to.have.length(0);
    expect(db.backupsInProgress.getInterrupted()).to.deep.equal({});
  });
});
