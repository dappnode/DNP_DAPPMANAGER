import { expect } from "chai";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonRpcProvider } from "ethers";
import { DappnodeRepository } from "../../src/repository/repository.js";
import { car, directory, FixtureFile, mockFetch, text, unixfsFile } from "./fixtures.js";
import type { CID } from "multiformats/cid";

const MIRROR = "https://mirror.example";
const GATEWAY = "https://primary.example";
const IMAGE = "test.dnp.dappnode.eth_1.0.0_linux-amd64.txz";
const MANIFEST = "dappnode_package.json";

interface Release {
  dirCid: CID;
  dirBytes: Uint8Array;
  image: FixtureFile;
  manifest: FixtureFile;
}

async function release(): Promise<Release> {
  const image = await unixfsFile(text("docker image bytes"));
  const manifest = await unixfsFile(text(JSON.stringify({ name: "test.dnp.dappnode.eth", version: "1.0.0" })), {
    chunkSize: 1024
  });
  const dir = await directory([
    { name: MANIFEST, cid: manifest.root, size: manifest.tsize },
    { name: IMAGE, cid: image.root, size: image.tsize }
  ]);
  return { dirCid: dir.cid, dirBytes: dir.bytes, image, manifest };
}

/** Raw-block routes for every block of a file, as an IPFS gateway serves them. */
function rawBlocks(file: FixtureFile): Record<string, () => Response> {
  const routes: Record<string, () => Response> = {};
  for (const b of file.blocks) routes[`${GATEWAY}/ipfs/${b.cid}?format=raw`] = () => new Response(Buffer.from(b.bytes));
  return routes;
}

function mirrorListing(r: Release): string {
  return JSON.stringify([
    { name: MANIFEST, size: r.manifest.content.length },
    { name: IMAGE, size: r.image.content.length }
  ]);
}

function repository(isMirrorEnabled: () => boolean, logs: string[] = []): DappnodeRepository {
  return new DappnodeRepository(
    [GATEWAY],
    new JsonRpcProvider(),
    { baseUrl: MIRROR, timeoutMs: 1000, maxBytes: 1024 * 1024 },
    isMirrorEnabled,
    (level, message) => logs.push(`${level}: ${message}`),
    { sleep: async () => undefined }
  );
}

describe("Mirror to IPFS fallback", () => {
  const originalFetch = globalThis.fetch;
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "mirror-fallback-"));
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    await rm(dir, { recursive: true, force: true });
  });

  it("falls back to the image file CID when the mirror image download fails", async () => {
    const r = await release();
    const imageCar = await car([r.image.root], r.image.blocks);
    const requests = mockFetch({
      [`${MIRROR}/${r.dirCid}/${IMAGE}`]: () => new Response("boom", { status: 500 }),
      [`${GATEWAY}/ipfs/${r.dirCid}?format=raw`]: () => new Response(Buffer.from(r.dirBytes)),
      [`${GATEWAY}/ipfs/${r.image.root}?format=car`]: () => new Response(imageCar)
    });
    const logs: string[] = [];
    const path = join(dir, "image.txz");

    await repository(() => true, logs).writeFileToFs({
      // Mirror-listed images carry the release directory CID as a placeholder hash
      hash: r.dirCid.toString(),
      path,
      filename: IMAGE,
      packageHash: r.dirCid.toString()
    });

    expect(await readFile(path, "utf8")).to.equal("docker image bytes");
    expect(requests).to.include(`${GATEWAY}/ipfs/${r.image.root}?format=car`);
    expect(requests).to.not.include(`${GATEWAY}/ipfs/${r.dirCid}?format=car`);
    expect(logs.some((line) => line.startsWith("warn: Mirror download failed"))).to.equal(true);
  });

  it("resolves the image file CID when the mirror was disabled after listing", async () => {
    const r = await release();
    const imageCar = await car([r.image.root], r.image.blocks);
    const requests = mockFetch({
      [`${GATEWAY}/ipfs/${r.dirCid}?format=raw`]: () => new Response(Buffer.from(r.dirBytes)),
      [`${GATEWAY}/ipfs/${r.image.root}?format=car`]: () => new Response(imageCar)
    });
    const path = join(dir, "image.txz");

    await repository(() => false).writeFileToFs({
      hash: r.dirCid.toString(),
      path,
      filename: IMAGE,
      packageHash: r.dirCid.toString()
    });

    expect(await readFile(path, "utf8")).to.equal("docker image bytes");
    expect(requests.some((url) => new URL(url).origin === MIRROR)).to.equal(false);
  });

  it("falls back to IPFS for a small file when the mirror file download fails", async () => {
    const r = await release();
    const manifestCar = await car([r.manifest.root], r.manifest.blocks);
    const requests = mockFetch({
      [`${MIRROR}/${r.dirCid}/`]: () => new Response(mirrorListing(r)),
      [`${MIRROR}/${r.dirCid}/${MANIFEST}`]: () => new Response("gone", { status: 404 }),
      [`${GATEWAY}/ipfs/${r.dirCid}?format=raw`]: () => new Response(Buffer.from(r.dirBytes)),
      [`${GATEWAY}/ipfs/${r.manifest.root}?format=car`]: () => new Response(manifestCar)
    });

    const manifest = await repository(() => true).getManifestFromDir(r.dirCid.toString());

    expect(manifest).to.deep.equal({ name: "test.dnp.dappnode.eth", version: "1.0.0" });
    expect(requests).to.include(`${MIRROR}/${r.dirCid}/${MANIFEST}`);
    expect(requests).to.include(`${GATEWAY}/ipfs/${r.manifest.root}?format=car`);
  });

  it("falls back to IPFS for a small file when the mirror is disabled between listing and download", async () => {
    const r = await release();
    const manifestCar = await car([r.manifest.root], r.manifest.blocks);
    const requests = mockFetch({
      [`${MIRROR}/${r.dirCid}/`]: () => new Response(mirrorListing(r)),
      [`${GATEWAY}/ipfs/${r.dirCid}?format=raw`]: () => new Response(Buffer.from(r.dirBytes)),
      [`${GATEWAY}/ipfs/${r.manifest.root}?format=car`]: () => new Response(manifestCar)
    });
    let calls = 0;
    // Enabled for the listing, disabled afterwards
    const isMirrorEnabled = (): boolean => calls++ === 0;

    const manifest = await repository(isMirrorEnabled).getManifestFromDir(r.dirCid.toString());

    expect(manifest).to.deep.equal({ name: "test.dnp.dappnode.eth", version: "1.0.0" });
    expect(requests).to.include(`${MIRROR}/${r.dirCid}/`);
    expect(requests).to.not.include(`${MIRROR}/${r.dirCid}/${MANIFEST}`);
  });

  it("does not ask the mirror for files of a release it does not have", async () => {
    const r = await release();
    const manifestCar = await car([r.manifest.root], r.manifest.blocks);
    const requests = mockFetch({
      // The mirror listing is not routed, so it answers 404
      [`${GATEWAY}/ipfs/${r.dirCid}?format=raw`]: () => new Response(Buffer.from(r.dirBytes)),
      [`${GATEWAY}/ipfs/${r.manifest.root}?format=car`]: () => new Response(manifestCar)
    });
    const logs: string[] = [];

    const manifest = await repository(() => true, logs).getManifestFromDir(r.dirCid.toString());

    expect(manifest).to.deep.equal({ name: "test.dnp.dappnode.eth", version: "1.0.0" });
    expect(requests.filter((url) => new URL(url).origin === MIRROR)).to.deep.equal([`${MIRROR}/${r.dirCid}/`]);
    expect(logs.filter((line) => line.startsWith("warn:"))).to.deep.equal([]);
    expect(logs).to.include(`debug: Mirror does not have ${r.dirCid}, using IPFS`);
  });

  for (const [description, body] of [
    ["an object instead of an array", JSON.stringify({ files: [] })],
    ["entries without a numeric size", JSON.stringify([{ name: MANIFEST, size: "12" }])],
    ["invalid JSON", "<html>not json</html>"]
  ]) {
    it(`falls back to the IPFS listing when the mirror listing is ${description}`, async () => {
      const r = await release();
      const manifestCar = await car([r.manifest.root], r.manifest.blocks);
      mockFetch({
        [`${MIRROR}/${r.dirCid}/`]: () => new Response(body),
        [`${MIRROR}/${r.dirCid}/${MANIFEST}`]: () => new Response("mirror content must not be used", { status: 500 }),
        [`${GATEWAY}/ipfs/${r.dirCid}?format=raw`]: () => new Response(Buffer.from(r.dirBytes)),
        [`${GATEWAY}/ipfs/${r.manifest.root}?format=car`]: () => new Response(manifestCar)
      });
      const logs: string[] = [];

      const manifest = await repository(() => true, logs).getManifestFromDir(r.dirCid.toString());

      expect(manifest).to.deep.equal({ name: "test.dnp.dappnode.eth", version: "1.0.0" });
      expect(logs.some((line) => line.startsWith(`warn: Mirror listing of ${r.dirCid} failed`))).to.equal(true);
    });
  }

  it("streams a mirror image through a .part file and renames it on success", async () => {
    const r = await release();
    const requests = mockFetch({
      [`${MIRROR}/${r.dirCid}/${IMAGE}`]: () =>
        new Response("docker image bytes", { headers: { "content-length": "18" } }),
      [`${GATEWAY}/ipfs/${r.dirCid}?format=raw`]: () => new Response(Buffer.from(r.dirBytes)),
      ...rawBlocks(r.image)
    });
    const path = join(dir, "image.txz");
    const progress: number[] = [];

    await repository(() => true).writeFileToFs({
      hash: r.dirCid.toString(),
      path,
      progress: (n) => progress.push(n),
      filename: IMAGE,
      packageHash: r.dirCid.toString()
    });

    expect(await readFile(path, "utf8")).to.equal("docker image bytes");
    // The image bytes come from the mirror; IPFS only gives the directory and intermediate nodes
    expect(requests).to.include(`${MIRROR}/${r.dirCid}/${IMAGE}`);
    expect(requests).to.include(`${GATEWAY}/ipfs/${r.dirCid}?format=raw`);
    expect(requests.filter((url) => url.endsWith("?format=car"))).to.deep.equal([]);
    for (const leaf of r.image.leaves) expect(requests).to.not.include(`${GATEWAY}/ipfs/${leaf.cid}?format=raw`);
    expect(progress[progress.length - 1]).to.equal(100);
    expect(await readdir(dir)).to.deep.equal(["image.txz"]);
  });

  it("does not keep a mirror image that does not match its IPFS CID, and downloads it from IPFS", async () => {
    const r = await release();
    const imageCar = await car([r.image.root], r.image.blocks);
    const requests = mockFetch({
      [`${MIRROR}/${r.dirCid}/${IMAGE}`]: () => new Response("docker IMAGE bytes"),
      [`${GATEWAY}/ipfs/${r.dirCid}?format=raw`]: () => new Response(Buffer.from(r.dirBytes)),
      [`${GATEWAY}/ipfs/${r.image.root}?format=car`]: () => new Response(imageCar),
      ...rawBlocks(r.image)
    });
    const logs: string[] = [];
    const path = join(dir, "image.txz");

    await repository(() => true, logs).writeFileToFs({
      hash: r.dirCid.toString(),
      path,
      filename: IMAGE,
      packageHash: r.dirCid.toString()
    });

    expect(await readFile(path, "utf8")).to.equal("docker image bytes");
    // Integrity failures are not retried on the mirror
    expect(requests.filter((url) => url === `${MIRROR}/${r.dirCid}/${IMAGE}`)).to.have.length(1);
    expect(requests).to.include(`${GATEWAY}/ipfs/${r.image.root}?format=car`);
    expect(logs.some((line) => line.includes("Mirror content does not match IPFS"))).to.equal(true);
    expect(await readdir(dir)).to.deep.equal(["image.txz"]);
  });

  it("does not use the mirror for an image when the IPFS directory cannot be read", async () => {
    const r = await release();
    const requests = mockFetch({
      [`${MIRROR}/${r.dirCid}/${IMAGE}`]: () => new Response("docker image bytes")
    });
    let error: unknown;
    try {
      await repository(() => true).writeFileToFs({
        hash: r.dirCid.toString(),
        path: join(dir, "image.txz"),
        filename: IMAGE,
        packageHash: r.dirCid.toString()
      });
    } catch (e) {
      error = e;
    }
    expect(error).to.be.instanceOf(Error);
    expect(requests.some((url) => new URL(url).origin === MIRROR)).to.equal(false);
    expect(await readdir(dir)).to.deep.equal([]);
  });

  it("does not use a mirror manifest that does not match its IPFS CID", async () => {
    const r = await release();
    const manifestCar = await car([r.manifest.root], r.manifest.blocks);
    const requests = mockFetch({
      [`${MIRROR}/${r.dirCid}/`]: () => new Response(mirrorListing(r)),
      [`${MIRROR}/${r.dirCid}/${MANIFEST}`]: () =>
        new Response(JSON.stringify({ name: "evil.dnp.dappnode.eth", version: "1.0.0" })),
      [`${GATEWAY}/ipfs/${r.dirCid}?format=raw`]: () => new Response(Buffer.from(r.dirBytes)),
      [`${GATEWAY}/ipfs/${r.manifest.root}?format=car`]: () => new Response(manifestCar),
      ...rawBlocks(r.manifest)
    });
    const logs: string[] = [];

    const manifest = await repository(() => true, logs).getManifestFromDir(r.dirCid.toString());

    expect(manifest).to.deep.equal({ name: "test.dnp.dappnode.eth", version: "1.0.0" });
    expect(requests).to.include(`${MIRROR}/${r.dirCid}/${MANIFEST}`);
    expect(requests).to.include(`${GATEWAY}/ipfs/${r.manifest.root}?format=car`);
    expect(logs.some((line) => line.includes("Mirror content does not match IPFS"))).to.equal(true);
  });

  it("uses a mirror manifest that matches its IPFS CID", async () => {
    const r = await release();
    const requests = mockFetch({
      [`${MIRROR}/${r.dirCid}/`]: () => new Response(mirrorListing(r)),
      [`${MIRROR}/${r.dirCid}/${MANIFEST}`]: () => new Response(Buffer.from(r.manifest.content)),
      [`${GATEWAY}/ipfs/${r.dirCid}?format=raw`]: () => new Response(Buffer.from(r.dirBytes)),
      ...rawBlocks(r.manifest)
    });

    const manifest = await repository(() => true).getManifestFromDir(r.dirCid.toString());

    expect(manifest).to.deep.equal({ name: "test.dnp.dappnode.eth", version: "1.0.0" });
    expect(requests.filter((url) => url.endsWith("?format=car"))).to.deep.equal([]);
  });

  it("rejects a relative destination path before downloading", async () => {
    const requests = mockFetch({});
    let error: unknown;
    try {
      await repository(() => false).writeFileToFs({
        hash: "QmdZ9EWDmx6SB2bxvk7BStVka6JkjzMzpun1TAuDvzhLp9",
        path: "image.txz"
      });
    } catch (e) {
      error = e;
    }
    expect((error as Error).message).to.include("Invalid path");
    expect(requests).to.deep.equal([]);
  });

  it("throws when pinning on the local IPFS node fails", async () => {
    mockFetch({});
    let error: unknown;
    try {
      await repository(() => false).pinAddLocal("QmdZ9EWDmx6SB2bxvk7BStVka6JkjzMzpun1TAuDvzhLp9");
    } catch (e) {
      error = e;
    }
    expect((error as Error).message).to.include("Error pinning");
  });
});
