import * as dagPb from "@ipld/dag-pb";
import { equals } from "multiformats/bytes";
import { CID } from "multiformats/cid";
import * as raw from "multiformats/codecs/raw";
import { sha256 } from "multiformats/hashes/sha2";
import { TransportError } from "./transport.js";
import { UnixfsType, decodeUnixfsData, unixfsTypeName } from "./unixfs.js";

/**
 * Largest leaf rebuilt from mirror bytes. Leaves are one chunk (256 KiB by default, 1 MiB at most
 * in Kubo); a bigger subtree is an intermediate node and is fetched from IPFS instead.
 */
const MAX_LEAF_BYTES = 1024 * 1024;
/** Real release DAGs are two or three levels deep. */
const MAX_DEPTH = 32;

/** Fetches one block by CID from IPFS. Must return bytes already verified against the CID. */
export type GetVerifiedBlock = (cid: CID) => Promise<Uint8Array>;

function integrity(message: string): TransportError {
  return new TransportError("integrity", `Mirror content does not match IPFS: ${message}`);
}

/**
 * Checks the bytes of a file served by the HTTP mirror against the UnixFS file CID it must have
 * on IPFS, and yields them in order, only once they are verified.
 *
 * The mirror serves plain files, not blocks. The file's intermediate DAG nodes, which are small
 * (a few blocks for a 400 MB image), are fetched from IPFS through `getBlock` and give the CID and
 * byte size of every leaf. Each leaf is then rebuilt from the next bytes of the mirror stream and
 * hashed against its CID. A leaf that cannot be rebuilt (an unusual encoding, or a subtree that is
 * not a leaf after all) is fetched from IPFS too, so verification never depends on guessing how the
 * file was chunked. Any byte that is not covered by a verified block fails the download.
 */
export async function* verifiedMirrorFile(
  root: CID,
  source: AsyncIterable<Uint8Array>,
  getBlock: GetVerifiedBlock
): AsyncGenerator<Uint8Array> {
  if (root.multihash.code !== sha256.code) throw integrity(`unsupported hash for ${root}`);
  const reader = new ByteReader(source);

  // Depth-first, children in file order. `size` is the subtree's file size from its parent's blocksizes.
  const stack: { cid: CID; size?: number; depth: number }[] = [{ cid: root, depth: 0 }];
  while (stack.length > 0) {
    const { cid, size, depth } = stack.pop()!;
    if (depth > MAX_DEPTH) throw integrity(`DAG of ${root} is deeper than ${MAX_DEPTH}`);

    // A small file is a single leaf: try the whole mirror file as that leaf before asking IPFS
    const candidate =
      size === undefined
        ? await reader.readUpTo(MAX_LEAF_BYTES + 1)
        : size <= MAX_LEAF_BYTES
          ? await reader.read(size)
          : undefined;
    if (candidate && candidate.length <= MAX_LEAF_BYTES && (await isLeaf(cid, candidate))) {
      yield candidate;
      continue;
    }
    if (candidate) reader.unread(candidate);

    // Not a leaf the mirror bytes rebuild: get the block itself
    const bytes = await getBlock(cid);
    if (cid.code === raw.code) {
      yield await reader.expect(bytes, cid);
      continue;
    }
    if (cid.code !== dagPb.code) throw integrity(`unsupported codec ${cid.code} for ${cid}`);

    const node = dagPb.decode(bytes);
    const unixfs = decodeUnixfsData(node.Data ?? new Uint8Array());
    if (unixfs.type !== UnixfsType.File && unixfs.type !== UnixfsType.Raw) {
      throw integrity(`${cid} is a UnixFS ${unixfsTypeName(unixfs.type)}, not file data`);
    }
    const data = unixfs.data ?? new Uint8Array();
    const blocksizes = unixfs.blocksizes;
    if (blocksizes.length !== node.Links.length)
      throw integrity(`${cid} has ${node.Links.length} links but ${blocksizes.length} block sizes`);
    const fileSize = data.length + blocksizes.reduce((sum, n) => sum + n, 0);
    if (size !== undefined && fileSize !== size)
      throw integrity(`${cid} holds ${fileSize} bytes, its parent says ${size}`);

    if (data.length > 0) yield await reader.expect(data, cid);
    for (let i = node.Links.length - 1; i >= 0; i--) {
      const hash = node.Links[i].Hash;
      stack.push({ cid: CID.asCID(hash) ?? CID.decode(hash.bytes), size: blocksizes[i], depth: depth + 1 });
    }
  }

  if (!(await reader.atEnd())) throw integrity(`the mirror file is longer than ${root}`);
}

/**
 * Whether `data` is the whole content of the leaf `cid`: a raw block, or a DAG-PB UnixFS leaf in the
 * encoding Kubo and Helia write (type, data, filesize, and no links).
 */
async function isLeaf(cid: CID, data: Uint8Array): Promise<boolean> {
  if (cid.multihash.code !== sha256.code) return false;
  if (cid.code === raw.code) return hashes(cid, data);
  if (cid.code !== dagPb.code) return false;
  for (const type of [UnixfsType.File, UnixfsType.Raw]) {
    if (await hashes(cid, dagPb.encode({ Data: unixfsLeafData(type, data), Links: [] }))) return true;
  }
  return false;
}

async function hashes(cid: CID, bytes: Uint8Array): Promise<boolean> {
  return equals((await sha256.digest(bytes)).bytes, cid.multihash.bytes);
}

function varint(value: number): number[] {
  const out: number[] = [];
  while (value >= 0x80) {
    out.push((value & 0x7f) | 0x80);
    value = Math.floor(value / 128);
  }
  out.push(value);
  return out;
}

/** UnixFS `Data` message of a leaf: Type = 1, Data = 2, filesize = 3, in field order. */
function unixfsLeafData(type: number, data: Uint8Array): Uint8Array {
  const head = [8, type];
  if (data.length > 0) head.push(18, ...varint(data.length));
  const tail = [24, ...varint(data.length)];
  const out = new Uint8Array(head.length + data.length + tail.length);
  out.set(head, 0);
  out.set(data, head.length);
  out.set(tail, head.length + data.length);
  return out;
}

/** Reads exact byte counts from a chunk stream, with push-back. */
class ByteReader {
  private readonly iterator: AsyncIterator<Uint8Array>;
  private readonly pending: Uint8Array[] = [];
  private done = false;

  constructor(source: AsyncIterable<Uint8Array>) {
    this.iterator = source[Symbol.asyncIterator]();
  }

  /** Exactly `n` bytes. Fails if the stream ends first. */
  async read(n: number): Promise<Uint8Array> {
    const bytes = await this.readUpTo(n);
    if (bytes.length < n) throw integrity("the mirror file is shorter than its IPFS DAG");
    return bytes;
  }

  /** Up to `n` bytes: fewer only at the end of the stream. */
  async readUpTo(n: number): Promise<Uint8Array> {
    const chunks: Uint8Array[] = [];
    let length = 0;
    while (length < n) {
      const chunk = await this.next();
      if (!chunk) break;
      const take = Math.min(chunk.length, n - length);
      chunks.push(chunk.subarray(0, take));
      if (take < chunk.length) this.pending.unshift(chunk.subarray(take));
      length += take;
    }
    if (chunks.length === 1) return chunks[0];
    const out = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  }

  /** Reads `expected.length` bytes and fails unless they equal `expected` (the data of the verified block `cid`). */
  async expect(expected: Uint8Array, cid: CID): Promise<Uint8Array> {
    const bytes = await this.read(expected.length);
    if (!equals(bytes, expected)) throw integrity(`bytes differ from block ${cid}`);
    return bytes;
  }

  unread(bytes: Uint8Array): void {
    if (bytes.length > 0) this.pending.unshift(bytes);
  }

  async atEnd(): Promise<boolean> {
    const chunk = await this.next();
    if (!chunk) return true;
    this.pending.unshift(chunk);
    return false;
  }

  private async next(): Promise<Uint8Array | undefined> {
    while (this.pending.length > 0) {
      const chunk = this.pending.shift()!;
      if (chunk.length > 0) return chunk;
    }
    while (!this.done) {
      const result = await this.iterator.next();
      if (result.done) {
        this.done = true;
        break;
      }
      if (result.value.length > 0) return result.value;
    }
    return undefined;
  }
}
