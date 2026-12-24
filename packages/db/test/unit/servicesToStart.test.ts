import { expect } from "chai";
import { pendingStarts } from "../../src/pendingStarts.js";
import * as db from "../../src/servicesToStart.js";

describe("forgetServicesToStart", () => {
  const dnpName = "geth.dnp.dappnode.eth";
  const newClient = "besu.public.dappnode.eth";
  const { remove } = pendingStarts;
  const record = (): void => pendingStarts.set(dnpName, { services: ["api"], reason: "switch", newClient });
  afterEach(() => {
    pendingStarts.remove = remove;
    pendingStarts.remove(dnpName);
  });

  it("Forgets the services of that package only, until it's undone", () => {
    const other = `hoodi-${dnpName}`;
    pendingStarts.set(other, { services: ["api"], reason: "switch", newClient });
    record();

    const forgotten = db.forgetServicesToStart(dnpName);
    expect(pendingStarts.get(dnpName)).to.equal(undefined);
    expect(pendingStarts.get(other)?.services).to.deep.equal(["api"]);
    expect(db.undoForgetServicesToStart(forgotten)).to.equal(true);
    // The operation that recorded it does not start the services any more
    expect(pendingStarts.getInterrupted()[dnpName]?.services).to.deep.equal(["api"]);
    pendingStarts.remove(other);
  });

  it("Does not undo it once the user starts, stops or removes the package", () => {
    record();
    const forgotten = db.forgetServicesToStart(dnpName);
    db.forgetServicesToStart(dnpName);
    expect(db.undoForgetServicesToStart(forgotten)).to.equal(false);
    expect(pendingStarts.get(dnpName)).to.equal(undefined);
  });

  it("Is noticed by the operations that read before what runs, and not by the ones of other packages", () => {
    const mark = db.getForgetMark();
    db.forgetServicesToStart(dnpName);
    expect(db.isForgottenSince(dnpName, mark)).to.equal(true);
    expect(db.isForgottenSince(`hoodi-${dnpName}`, mark)).to.equal(false);
    expect(db.isForgottenSince(dnpName, db.getForgetMark())).to.equal(false);

    expect(db.recordPendingStart(dnpName, { services: ["api"], reason: "install" }, mark)).to.equal(false);
    expect(pendingStarts.get(dnpName)).to.equal(undefined);
    expect(db.recordPendingStart(dnpName, { services: ["api"], reason: "install" }, db.getForgetMark())).to.equal(true);
  });

  it("Forgets what is recorded while the package is being stopped", async () => {
    await db.withForgottenServicesToStart(dnpName, async () => record());
    expect(pendingStarts.get(dnpName)).to.equal(undefined);
  });

  it("Still stops the package if the db can't be written", async () => {
    record();
    pendingStarts.remove = () => {
      throw Error("ENOSPC: no space left on device");
    };
    let isStopped = false;
    const error = await db
      .withForgottenServicesToStart(dnpName, async () => {
        isStopped = true;
      })
      .catch((e) => e);
    expect(isStopped).to.equal(true);
    expect(error?.message).to.include("ENOSPC");
  });

  it("Keeps a client change that did not end if the disk is full, but starts nothing", () => {
    record();
    pendingStarts.setInterrupted(dnpName);
    const mark = db.getForgetMark();
    db.forgetServicesOnFullDisk(dnpName);
    expect(pendingStarts.getInterrupted()[dnpName]).to.deep.include({ services: [], reason: "switch", newClient });
    expect(db.isForgottenSince(dnpName, mark)).to.equal(true);

    // A change in progress goes on
    record();
    db.forgetServicesOnFullDisk(dnpName);
    expect(pendingStarts.getInterrupted()).to.deep.equal({});
    expect(pendingStarts.get(dnpName)?.services).to.deep.equal([]);
  });

  it("Forgets any other operation if the disk is full", () => {
    pendingStarts.set(dnpName, { services: ["api"], reason: "install" });
    const mark = db.getForgetMark();
    db.forgetServicesOnFullDisk(dnpName);
    expect(pendingStarts.get(dnpName)).to.equal(undefined);
    // The operation does not record it again
    expect(db.recordPendingStart(dnpName, { services: ["api"], reason: "install" }, mark)).to.equal(false);
  });

  it("Leaves to an operation what the one before it left to start, except a client change", () => {
    const { getLeftOver } = pendingStarts;
    expect(getLeftOver(dnpName, "install")).to.deep.equal([]);
    pendingStarts.set(dnpName, { services: ["api"], reason: "backup" });
    // The backup in progress starts them
    expect(getLeftOver(dnpName, "install")).to.equal(null);
    pendingStarts.setInterrupted(dnpName);
    expect(getLeftOver(dnpName, "install")).to.deep.equal(["api"]);
    pendingStarts.set(dnpName, { services: ["api"], reason: "switch" });
    pendingStarts.setInterrupted(dnpName);
    expect(getLeftOver(dnpName, "install")).to.equal(null);
  });
});
