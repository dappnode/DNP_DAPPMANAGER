import "mocha";
import { expect } from "chai";
import { Category, HostOsEndOfLife, Priority, Status } from "@dappnode/types";
import { getEndOfLifeNotification, getNotificationToSend } from "../../src/hostOsEndOfLife/index.js";

const endOfLife: HostOsEndOfLife = {
  releaseName: "Debian 11 (bullseye)",
  endOfLifeMonth: "August 2026",
  kernel: "5.10.0-46-amd64"
};

describe("daemons > hostOsEndOfLife", () => {
  describe("getNotificationToSend", () => {
    it("warns on an end-of-life release with no active warning", () => {
      expect(getNotificationToSend(endOfLife, false)?.status).to.equal(Status.triggered);
    });

    it("does not repeat a warning that is still active", () => {
      expect(getNotificationToSend(endOfLife, true)).to.equal(null);
    });

    it("resolves an active warning once the release is no longer end of life", () => {
      expect(getNotificationToSend(null, true)?.status).to.equal(Status.resolved);
    });

    it("sends nothing on a supported release with no warning", () => {
      expect(getNotificationToSend(null, false)).to.equal(null);
    });

    it("uses the same correlation id to warn and to resolve", () => {
      const warning = getNotificationToSend(endOfLife, false);
      const resolved = getNotificationToSend(null, true);

      expect(warning?.correlationId).to.equal("core-host-os-end-of-life");
      expect(resolved?.correlationId).to.equal(warning?.correlationId);
    });
  });

  describe("getEndOfLifeNotification", () => {
    it("builds a critical banner naming the release, the month, the kernel and the backup", () => {
      expect(getEndOfLifeNotification(endOfLife)).to.deep.equal({
        title: "Debian 11 (bullseye) no longer receives security updates",
        dnpName: "dappmanager.dnp.dappnode.eth",
        body: "This Dappnode runs **Debian 11 (bullseye)**, which stopped receiving security updates in August 2026. Its Linux kernel (5.10.0-46-amd64) and system packages no longer get fixes for new vulnerabilities, which puts this Dappnode and any validator keys on it at risk.\n\nTo stay protected, upgrade the operating system to a supported release or reinstall Dappnode from the latest ISO. Create a full backup in System > Backup first: it can be restored on the new install.",
        callToAction: { title: "View details", url: "http://my.dappnode/system/host" },
        category: Category.system,
        priority: Priority.critical,
        status: Status.triggered,
        isBanner: true,
        isRemote: false,
        correlationId: "core-host-os-end-of-life"
      });
    });
  });
});
