import "mocha";
import { expect } from "chai";
import { Category, HostOsSupport, Notification, Priority, Status } from "@dappnode/types";
import {
  HOST_OS_END_OF_LIFE_CORRELATION_ID,
  getEndOfLifeNotification,
  getHostOsNotificationAction,
  getResolvedNotification
} from "../../src/hostOsSupport/index.js";

const endOfLife: HostOsSupport = {
  status: "end-of-life",
  os: "debian",
  versionCodename: "bullseye",
  kernel: "5.10.0-46-amd64",
  releaseName: "Debian 11 (bullseye)",
  endOfLifeDate: "2026-08-31"
};

const supported: HostOsSupport = {
  status: "supported",
  os: "debian",
  versionCodename: "bookworm",
  kernel: "6.1.0-50-amd64",
  releaseName: "Debian 12 (bookworm)",
  endOfLifeDate: "2028-06-30"
};

const unknown: HostOsSupport = {
  status: "unknown",
  os: "debian",
  versionCodename: "forky",
  kernel: "6.17.10+deb14-amd64"
};

function warning(status: Status, seen = false): Notification {
  return {
    ...getEndOfLifeNotification(endOfLife),
    id: 1,
    timestamp: 100,
    seen,
    status
  };
}

describe("daemons > hostOsSupport", () => {
  describe("getHostOsNotificationAction", () => {
    it("triggers the warning on an end-of-life release with no recent warning", () => {
      expect(getHostOsNotificationAction(endOfLife, undefined)).to.equal("trigger");
    });

    it("triggers the warning again after a previous one was resolved", () => {
      expect(getHostOsNotificationAction(endOfLife, warning(Status.resolved))).to.equal("trigger");
    });

    it("does not repeat a recent warning, whether or not the user dismissed it", () => {
      expect(getHostOsNotificationAction(endOfLife, warning(Status.triggered))).to.equal("none");
      expect(getHostOsNotificationAction(endOfLife, warning(Status.triggered, true))).to.equal("none");
    });

    it("stays silent on supported and unknown releases with no warning", () => {
      expect(getHostOsNotificationAction(supported, undefined)).to.equal("none");
      expect(getHostOsNotificationAction(unknown, undefined)).to.equal("none");
      expect(getHostOsNotificationAction(supported, warning(Status.resolved))).to.equal("none");
    });

    it("resolves an active warning once the host runs another release", () => {
      expect(getHostOsNotificationAction(supported, warning(Status.triggered))).to.equal("resolve");
      expect(getHostOsNotificationAction(unknown, warning(Status.triggered))).to.equal("resolve");
    });
  });

  describe("getEndOfLifeNotification", () => {
    it("builds a critical banner naming the release, the month, the kernel and the backup", () => {
      const notification = getEndOfLifeNotification(endOfLife);

      expect(notification).to.deep.equal({
        title: "Debian 11 (bullseye) no longer receives security updates",
        dnpName: "dappmanager.dnp.dappnode.eth",
        body: "This Dappnode runs **Debian 11 (bullseye)**, which stopped receiving security updates in August 2026. Its Linux kernel (5.10.0-46-amd64) and system packages no longer get fixes for new vulnerabilities, which puts this Dappnode and any validator keys on it at risk.\n\nTo stay protected, upgrade the operating system to a supported release or reinstall Dappnode from the latest ISO. Create a full backup in System > Backup first: it can be restored on the new install.",
        callToAction: { title: "View details", url: "http://my.dappnode/system/host" },
        category: Category.system,
        priority: Priority.critical,
        status: Status.triggered,
        isBanner: true,
        isRemote: false,
        correlationId: HOST_OS_END_OF_LIFE_CORRELATION_ID
      });
    });

    it("formats the month in UTC, so the last day of a month is not shifted", () => {
      const notification = getEndOfLifeNotification({ ...endOfLife, endOfLifeDate: "2025-05-31" });
      expect(notification.body).to.contain("in May 2025.");

      const firstDay = getEndOfLifeNotification({ ...endOfLife, endOfLifeDate: "2022-07-01" });
      expect(firstDay.body).to.contain("in July 2022.");
    });
  });

  describe("getResolvedNotification", () => {
    it("names the supported release and how long it is supported", () => {
      const notification = getResolvedNotification(supported);

      expect(notification.status).to.equal(Status.resolved);
      expect(notification.priority).to.equal(Priority.low);
      expect(notification.isBanner).to.equal(true);
      expect(notification.correlationId).to.equal(HOST_OS_END_OF_LIFE_CORRELATION_ID);
      expect(notification.body).to.equal(
        "This Dappnode now runs **Debian 12 (bookworm)**, which receives security updates until June 2028."
      );
    });

    it("makes no support claim for an unknown release", () => {
      const notification = getResolvedNotification(unknown);

      expect(notification.status).to.equal(Status.resolved);
      expect(notification.body).to.equal(
        "This Dappnode no longer runs the end-of-life release. Dappnode cannot tell whether the current one (debian forky) receives security updates."
      );
    });
  });
});
