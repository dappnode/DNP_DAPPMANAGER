import "mocha";
import { expect } from "chai";
import { formatSystemUpdateNotification } from "../../src/autoUpdates/formatNotificationBody.js";

describe("daemons / autoUpdates / formatNotificationBody", () => {
  it("lists each system package on its own line", () => {
    const body = formatSystemUpdateNotification({
      packages: [
        { name: "dappmanager.dnp.dappnode.eth", from: "0.2.1", to: "0.2.2", warningOnInstall: "" },
        { name: "bind.dnp.dappnode.eth", from: "0.2.5", to: "0.2.6", warningOnInstall: "" }
      ],
      autoUpdatesEnabled: false
    });

    expect(body.split("\n")).to.deep.equal([
      "New system version ready to install",
      "",
      " - Dappmanager: 0.2.2 (current: 0.2.1)",
      " - Bind: 0.2.6 (current: 0.2.5)"
    ]);
  });
});
