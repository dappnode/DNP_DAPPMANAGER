import { expect } from "chai";
import * as dagPb from "@ipld/dag-pb";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { verifiedMirrorFile } from "../../src/repository/verifiedMirror.js";
import { TransportError } from "../../src/repository/transport.js";
import { FixtureFile, unixfsFile, text } from "./fixtures.js";

/** A block source over the fixture's blocks that records which CIDs were asked for. */
function blockSource(file: FixtureFile): { getBlock: (cid: CID) => Promise<Uint8Array>; requested: string[] } {
  const requested: string[] = [];
  const blocks = new Map(file.blocks.map((b) => [b.cid.toString(), b.bytes]));
  return {
    requested,
    getBlock: async (cid) => {
      requested.push(cid.toString());
      const bytes = blocks.get(cid.toString());
      if (!bytes) throw Error(`no block ${cid}`);
      return bytes;
    }
  };
}

async function* chunked(bytes: Uint8Array, size: number): AsyncGenerator<Uint8Array> {
  for (let i = 0; i < bytes.length; i += size) yield bytes.slice(i, i + size);
}

async function run(
  file: FixtureFile,
  mirrorBytes: Uint8Array,
  chunkSize = 5
): Promise<{ out: Uint8Array; requested: string[] }> {
  const { getBlock, requested } = blockSource(file);
  const parts: number[] = [];
  for await (const chunk of verifiedMirrorFile(file.root, chunked(mirrorBytes, chunkSize), getBlock))
    parts.push(...chunk);
  return { out: Uint8Array.from(parts), requested };
}

/** Runs and returns the error and every byte yielded before it. */
async function runFailing(
  file: FixtureFile,
  mirrorBytes: Uint8Array
): Promise<{ error: unknown; yielded: Uint8Array }> {
  const { getBlock } = blockSource(file);
  const parts: number[] = [];
  try {
    for await (const chunk of verifiedMirrorFile(file.root, chunked(mirrorBytes, 3), getBlock)) parts.push(...chunk);
  } catch (error) {
    return { error, yielded: Uint8Array.from(parts) };
  }
  throw Error("expected verification to fail");
}

const intermediate = (file: FixtureFile): string[] =>
  file.blocks.filter((b) => !file.leaves.includes(b)).map((b) => b.cid.toString());

const content = text("the bytes of a docker image, long enough for a few levels of DAG");

describe("verifiedMirrorFile", () => {
  for (const [name, options] of [
    ["raw leaves (CIDv1)", { version: 1 as const }],
    ["DAG-PB leaves (CIDv0, as Kubo writes)", { version: 0 as const, dagPbLeaves: true }]
  ] as const) {
    it(`passes a correct file with ${name}, fetching only intermediate nodes from IPFS`, async () => {
      const file = await unixfsFile(content, { chunkSize: 4, fanout: 3, ...options });
      for (const size of [1, 4, 7, 1000]) {
        const { out, requested } = await run(file, content, size);
        expect(Buffer.from(out).toString()).to.equal(Buffer.from(content).toString());
        expect(requested.sort()).to.deep.equal(intermediate(file).sort());
      }
    });
  }

  it("checks a single-leaf file without asking IPFS", async () => {
    const manifest = text(JSON.stringify({ name: "test.dnp.dappnode.eth", version: "1.0.0" }));
    const file = await unixfsFile(manifest, { chunkSize: 1024, version: 0, dagPbLeaves: true });
    expect(file.blocks).to.have.length(1);
    const { out, requested } = await run(file, manifest);
    expect(out).to.deep.equal(manifest);
    expect(requested).to.deep.equal([]);
  });

  it("falls back to the IPFS block for a leaf in an encoding it does not rebuild", async () => {
    // A leaf with a mode field (UnixFS field 7) cannot be rebuilt from the bytes alone
    const data = text("abcd");
    const leafData = Uint8Array.from([8, 2, 18, 4, ...data, 24, 4, 56, 0xa4, 0x03]);
    const leafBytes = dagPb.encode(dagPb.prepare({ Data: leafData, Links: [] }));
    const leaf = { cid: CID.createV0(await sha256.digest(leafBytes)), bytes: leafBytes };
    const file: FixtureFile = {
      root: leaf.cid,
      blocks: [leaf],
      leaves: [leaf],
      content: data,
      tsize: leafBytes.length,
      ranges: new Map()
    };
    const { out, requested } = await run(file, data);
    expect(out).to.deep.equal(data);
    expect(requested).to.deep.equal([leaf.cid.toString()]);
  });

  for (const [name, tamper] of [
    ["a changed byte", (b: Uint8Array) => Uint8Array.from(b, (x, i) => (i === 30 ? x ^ 1 : x))],
    ["a missing tail", (b: Uint8Array) => b.slice(0, b.length - 3)],
    ["extra bytes at the end", (b: Uint8Array) => Uint8Array.from([...b, 0x0a])],
    ["a different file", () => text("a completely different file of another length")]
  ] as const) {
    for (const [leafName, options] of [
      ["raw", {}],
      ["DAG-PB", { version: 0 as const, dagPbLeaves: true }]
    ] as const) {
      it(`rejects mirror bytes with ${name} (${leafName} leaves), yielding only verified bytes`, async () => {
        const file = await unixfsFile(content, { chunkSize: 4, fanout: 3, ...options });
        const { error, yielded } = await runFailing(file, tamper(content));
        expect(error).to.be.instanceOf(TransportError);
        expect((error as TransportError).kind).to.equal("integrity");
        expect(Buffer.from(content).subarray(0, yielded.length).equals(Buffer.from(yielded))).to.equal(true);
        if (name === "extra bytes at the end") expect(yielded.length).to.equal(content.length);
        else expect(yielded.length).to.be.lessThan(content.length);
      });
    }
  }

  it("rejects a single-leaf file the mirror changed", async () => {
    const manifest = text(JSON.stringify({ name: "test.dnp.dappnode.eth", version: "1.0.0" }));
    const file = await unixfsFile(manifest, { chunkSize: 1024, version: 0, dagPbLeaves: true });
    const { error, yielded } = await runFailing(
      file,
      text(JSON.stringify({ name: "evil.dnp.dappnode.eth", version: "1.0.0" }))
    );
    expect((error as TransportError).kind).to.equal("integrity");
    expect(yielded).to.have.length(0);
  });

  it("fails as an integrity error when IPFS cannot give an intermediate node", async () => {
    const file = await unixfsFile(content, { chunkSize: 4, fanout: 3 });
    const getBlock = async (): Promise<Uint8Array> => {
      throw Error("gateway down");
    };
    let error: unknown;
    try {
      for await (const chunk of verifiedMirrorFile(file.root, chunked(content, 8), getBlock)) void chunk;
    } catch (e) {
      error = e;
    }
    expect((error as Error).message).to.include("gateway down");
  });
});
