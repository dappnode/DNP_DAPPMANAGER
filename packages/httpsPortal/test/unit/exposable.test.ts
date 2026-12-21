import { expect } from "chai";
import { parseExposableServiceManifest } from "../../src/exposable/parseExposable.js";
import { ExposableServiceInfo, ExposableServiceManifestInfo, InstalledPackageData } from "@dappnode/types";
import { mockDnp, mockContainer } from "../testUtils.js";

describe("modules / https-portal / exposable", () => {
  it("Should parse manifest.exposable", () => {
    const manifestExposable: ExposableServiceManifestInfo[] = [
      { name: "name1", port: 1111 },
      { broken: true } as unknown as ExposableServiceManifestInfo,
      { name: "name3", description: "desc3", serviceName: "serv3", port: 3333 }
    ];

    const dnpName = "mock-dnp.dnp.dappnode.eth";
    const serviceName = dnpName;
    const dnp: InstalledPackageData = {
      ...mockDnp,
      dnpName,
      containers: [{ ...mockContainer, serviceName }]
    };

    const expectedExposable: ExposableServiceInfo[] = [
      {
        fromSubdomain: "mock-dnp",
        name: "name1",
        description: "",
        dnpName: "mock-dnp.dnp.dappnode.eth",
        serviceName: "mock-dnp.dnp.dappnode.eth",
        port: 1111,
        external: true
      },
      {
        fromSubdomain: "serv-mock-dnp",
        name: "name3",
        description: "desc3",
        dnpName: "mock-dnp.dnp.dappnode.eth",
        serviceName: "serv3",
        port: 3333,
        external: true
      }
    ];

    const exposable = parseExposableServiceManifest(dnp, manifestExposable);

    expect(exposable).to.deep.equal(expectedExposable);
  });

  it("Should keep a service internal when the manifest says external: false", () => {
    const manifestExposable: ExposableServiceManifestInfo[] = [
      { name: "internal", port: 1111, external: false },
      { name: "external", port: 2222, external: true },
      { name: "default", port: 3333 }
    ];

    const exposable = parseExposableServiceManifest({ ...mockDnp, containers: [mockContainer] }, manifestExposable);

    expect(exposable.map((info) => [info.name, info.external])).to.deep.equal([
      ["internal", false],
      ["external", true],
      ["default", true]
    ]);
  });
});
