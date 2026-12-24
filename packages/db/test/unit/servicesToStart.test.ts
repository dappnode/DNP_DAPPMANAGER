import { expect } from "chai";
import * as db from "../../src/servicesToStart.js";

describe("forgetServicesToStart", () => {
  const dnpName = "geth.dnp.dappnode.eth";
  const container = `DAppNodePackage-${dnpName}`;
  afterEach(() => db.diskUsageStoppedContainers.set({}));

  it("Forgets the containers of that package only, until it's undone", () => {
    const others = { "DAppNodePackage-hoodi-geth.dnp.dappnode.eth": 1, "DAppNodeCore-ipfs.dnp.dappnode.eth": 2 };
    const geth = { "DAppNodePackage-geth.dnp.dappnode.eth": 3, "DAppNodePackage-api.geth.dnp.dappnode.eth": 4 };
    db.diskUsageStoppedContainers.set({ ...others, ...geth });

    const forgotten = db.forgetServicesToStart(dnpName);
    expect(db.diskUsageStoppedContainers.get()).to.deep.equal(others);
    expect(db.undoForgetServicesToStart(forgotten)).to.equal(true);
    expect(db.diskUsageStoppedContainers.get()).to.deep.equal({ ...others, ...geth });
  });

  it("Undoes what the same operation forgot in several times", () => {
    db.diskUsageStoppedContainers.set({ [container]: 1 });
    const first = db.forgetServicesToStart(dnpName);
    db.undoForgetServicesToStart(db.forgetServicesToStart(dnpName, first));

    expect(db.diskUsageStoppedContainers.get()).to.deep.equal({ [container]: 1 });
  });

  it("Does not undo it once the user starts, stops or removes the package", () => {
    db.diskUsageStoppedContainers.set({ [container]: 1 });
    const forgotten = db.forgetServicesToStart(dnpName);
    db.forgetServicesToStart(dnpName);
    expect(db.undoForgetServicesToStart(forgotten)).to.equal(false);
    db.undoForgetServicesToStart(db.forgetServicesToStart(dnpName, forgotten));
    expect(db.diskUsageStoppedContainers.get()).to.deep.equal({});
  });

  it("Is not noticed any more once it's undone, unless the package was forgotten before too", () => {
    const mark = db.getForgetMark();
    const first = db.forgetServicesToStart(dnpName);
    // The same operation forgets it again
    db.undoForgetServicesToStart(db.forgetServicesToStart(dnpName, first));
    expect(db.isForgottenSince(dnpName, mark)).to.equal(false);

    db.forgetServicesToStart(dnpName);
    db.undoForgetServicesToStart(db.forgetServicesToStart(dnpName));
    expect(db.isForgottenSince(dnpName, mark)).to.equal(true);
  });

  it("Is noticed by the operations that read before what runs, and not by the ones of other packages", () => {
    const mark = db.getForgetMark();
    db.forgetServicesToStart(dnpName);
    for (const name of [dnpName, container, `DAppNodePackage-api.${dnpName}`])
      expect(db.isForgottenSince(name, mark)).to.equal(true);
    expect(db.isForgottenSince("DAppNodePackage-hoodi-geth.dnp.dappnode.eth", mark)).to.equal(false);
    expect(db.isForgottenSince(dnpName, db.getForgetMark())).to.equal(false);
  });

  it("Forgets what is recorded while the package is being stopped", async () => {
    await db.withForgottenServicesToStart(dnpName, async () => {
      db.diskUsageStoppedContainers.set({ [container]: 1 });
    });
    expect(db.diskUsageStoppedContainers.get()).to.deep.equal({});
  });

  it("Still stops the package if the db can't be written", async () => {
    const { set } = db.diskUsageStoppedContainers;
    db.diskUsageStoppedContainers.set({ [container]: 1 });
    db.diskUsageStoppedContainers.set = () => {
      throw Error("ENOSPC: no space left on device");
    };
    let isStopped = false;
    try {
      const error = await db
        .withForgottenServicesToStart(dnpName, async () => {
          isStopped = true;
        })
        .catch((e) => e);
      expect(isStopped).to.equal(true);
      expect(error?.message).to.include("ENOSPC");
    } finally {
      db.diskUsageStoppedContainers.set = set;
    }
  });
});
