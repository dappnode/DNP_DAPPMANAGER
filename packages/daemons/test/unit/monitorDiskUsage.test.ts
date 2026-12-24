import "mocha";
import { expect } from "chai";
import fs from "fs";
import os from "os";
import path from "path";
import * as db from "@dappnode/db";
import { notifications } from "@dappnode/notifications";
import { ConsensusClientHoodi, NotificationPayload } from "@dappnode/types";
import { monitorDiskUsage } from "../../src/diskUsage/index.js";
import { disconnectDocker } from "../../../dockerApi/test/disconnectDocker.js";

describe("daemons > monitorDiskUsage", () => {
  const originalPath = process.env.PATH;
  const originalSendNotification = notifications.sendNotification;
  const originalForget = db.pendingStarts.removeServices;
  const teku = ConsensusClientHoodi.Teku;
  const lighthouse = ConsensusClientHoodi.Lighthouse;
  const ipfs = "ipfs.dnp.dappnode.eth";
  let reconnectDocker: () => void;
  let testDir: string;
  let sent: NotificationPayload[];

  const file = (name: string): string => path.join(testDir, name);

  async function checkWith(availableGb: number): Promise<void> {
    fs.writeFileSync(file("df"), `#!/bin/sh\necho "header"\necho "/dev/sda1 1 1 ${availableGb * 1e6}"\n`, {
      mode: 0o755
    });
    await monitorDiskUsage();
  }

  const record = (dnpName: string): void =>
    db.pendingStarts.set(dnpName, { services: ["main"], reason: "switch", newClient: lighthouse });

  const getServices = (dnpName: string): string[] | undefined => db.pendingStarts.get(dnpName)?.services;

  /** Containers that `docker stop` was called with, one item per call */
  const getStopped = (): string[] => fs.readFileSync(file("stopped"), "utf8").split("\n").filter(Boolean);

  beforeEach(() => {
    db.clearMainDb();
    db.clearCacheDb();
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), "disk-usage-"));
    // Name, state and package of each container
    fs.writeFileSync(
      file("containers"),
      [
        `DAppNodePackage-beacon-chain.${teku} running ${teku}`,
        `DAppNodePackage-validator.${lighthouse} exited ${lighthouse}`,
        `DAppNodeCore-${ipfs} running ${ipfs}`,
        ""
      ].join("\n")
    );
    fs.writeFileSync(file("stopped"), "");
    // While the file `hold` exists the containers are being stopped
    fs.writeFileSync(
      file("docker"),
      `#!/bin/sh
cd ${testDir}
names="$(printf '%s\\n' "$@" | sed -n 's/^name=//p')"
case "$1 $2" in
  "ps --all") grep -F "$names" containers | cut -d " " -f 3 ;;
  "ps "*) grep -F "$names" containers | grep " running " | cut -d " " -f 1 ;;
  "stop "*)
    shift
    echo "$*" >> stopped
    while [ -e hold ]; do sleep 0.01; done
    printf '%s\\n' "$@" ;;
esac
`,
      { mode: 0o755 }
    );
    process.env.PATH = `${testDir}:${originalPath}`;
    reconnectDocker = disconnectDocker();
    sent = [];
    notifications.sendNotification = async (payload) => {
      sent.push(payload);
    };
  });

  afterEach(() => {
    process.env.PATH = originalPath;
    reconnectDocker();
    notifications.sendNotification = originalSendNotification;
    db.pendingStarts.removeServices = originalForget;
    db.clearMainDb();
    db.clearCacheDb();
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  it("Stops the packages once, and asks the user to start them", async () => {
    for (const availableGb of [4, 4, 5.5]) await checkWith(availableGb);
    expect(getStopped()).to.deep.equal([`DAppNodePackage-beacon-chain.${teku}`]);
    expect(sent.map(({ body }) => body.split("\n\n").pop())).to.deep.equal([
      "Please, free up enough disk space and start them again."
    ]);
  });

  it("Has nothing left to start of the packages, also of the ones that were already stopped", async () => {
    for (const dnpName of [teku, lighthouse, ipfs]) record(dnpName);
    await checkWith(4);
    expect([teku, lighthouse, ipfs].map(getServices)).to.deep.equal([[], [], ["main"]]);

    // The ipfs package is only stopped now
    await checkWith(0.5);
    expect(getServices(ipfs)).to.deep.equal([]);
  });

  it("Has nothing left to start of an operation that reads what runs while the packages are being stopped", async () => {
    fs.writeFileSync(file("hold"), "");
    record(lighthouse);
    const checked = checkWith(4);
    while (getStopped().length === 0) await new Promise((resolve) => setTimeout(resolve, 10));
    // Nothing starts it meanwhile either
    expect(getServices(lighthouse)).to.deep.equal([]);
    record(teku);
    fs.rmSync(file("hold"));
    await checked;
    expect(getServices(teku)).to.deep.equal([]);
  });

  it("Stops the packages also if the db can't be written", async () => {
    db.pendingStarts.removeServices = () => {
      throw Error("ENOSPC: no space left on device");
    };
    await checkWith(4);
    expect(getStopped()).to.have.length(1);
    expect(sent).to.have.length(1);
  });
});
