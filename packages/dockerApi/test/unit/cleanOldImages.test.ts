import "mocha";
import { expect } from "chai";
import { docker } from "../../src/api/docker.js";
import { dockerCleanOldImages } from "../../src/cleanOldImages.js";

describe("dockerCleanOldImages", () => {
  const { listImages, getImage } = docker;
  // The client keeps the socket of its first request in `socketPathCache`
  const modem = docker.modem as { socketPath?: string; socketPathCache?: string };
  const { socketPath, socketPathCache } = modem;
  let removed: string[];

  /** @param images Tags of each image, by id */
  function mockImages(images: Record<string, string[] | null>): void {
    docker.listImages = (async () =>
      Object.entries(images).map(([Id, RepoTags]) => ({ Id, RepoTags }))) as unknown as typeof docker.listImages;
  }

  beforeEach(() => {
    // A call that is not replaced fails, instead of reaching the docker of this machine
    Object.assign(modem, { socketPath: "/nonexistent/docker.sock", socketPathCache: undefined });
    removed = [];
    docker.getImage = ((id: string) => ({
      remove: async () => removed.push(id)
    })) as unknown as typeof docker.getImage;
  });

  afterEach(() => {
    Object.assign(docker, { listImages, getImage });
    Object.assign(modem, { socketPath, socketPathCache });
  });

  it("Removes only the older versions of the package", async () => {
    mockImages({
      old: ["geth.dnp.dappnode.eth:0.1.0"],
      oldService: ["api.geth.dnp.dappnode.eth:0.1.0"],
      current: ["geth.dnp.dappnode.eth:0.2.0"],
      other: ["hoodi-geth.dnp.dappnode.eth:0.1.0"],
      alsoOther: ["geth.dnp.dappnode.eth:0.1.0", "mine:latest"]
    });
    await dockerCleanOldImages("geth.dnp.dappnode.eth", "0.2.0");
    expect(removed).to.deep.equal(["old", "oldService"]);
  });

  it("Keeps the images without tags", async () => {
    mockImages({ untagged: [], alsoUntagged: null, old: ["geth.dnp.dappnode.eth:0.1.0"] });
    await dockerCleanOldImages("geth.dnp.dappnode.eth", "0.2.0");
    expect(removed).to.deep.equal(["old"]);
  });
});
