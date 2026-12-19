import { expect } from "chai";
import { JsonRpcProvider, Wallet } from "ethers";
import { IPFSEntry } from "kubo-rpc-client";
import { ReleaseSignatureStatusCode, TrustedReleaseKey } from "@dappnode/types";
import { DappnodeRepository } from "../../src/repository/repository.js";
import { serializeIpfsDirectory } from "../../src/repository/releaseSignature.js";
import { FixtureFile, directory, mockFetch, text, unixfsFile } from "./fixtures.js";

const MIRROR = "https://mirror.example";
const GATEWAY = "https://primary.example";
const DNP_NAME = "test.dnp.dappnode.eth";
const IMAGE = `${DNP_NAME}_1.0.0_linux-amd64.txz`;

const wallet = Wallet.createRandom();
const trustedKeys: TrustedReleaseKey[] = [
  { name: "Test key", signatureProtocol: "ECDSA_256", dnpNameSuffix: ".dnp.dappnode.eth", key: wallet.address }
];

interface MirrorRelease {
  dirCid: string;
  routes: Record<string, () => Response>;
  files: Record<string, FixtureFile>;
}

/**
 * A release served by both IPFS (directory and every block, raw) and the mirror (files and a listing).
 * `signed` adds a signature.json by the trusted key; `hideSignature` leaves it out of the mirror listing.
 */
async function mirrorRelease({
  signed,
  hideSignature = false
}: {
  signed: boolean;
  hideSignature?: boolean;
}): Promise<MirrorRelease> {
  const contents: Record<string, Uint8Array> = {
    "dappnode_package.json": text(JSON.stringify({ name: DNP_NAME, version: "1.0.0", type: "service" })),
    "docker-compose.yml": text(`version: "3.5"\nservices:\n  ${DNP_NAME}:\n    image: "${DNP_NAME}:1.0.0"\n`),
    [IMAGE]: text("docker image bytes")
  };
  const files: Record<string, FixtureFile> = {};
  for (const [name, bytes] of Object.entries(contents)) files[name] = await unixfsFile(bytes, { chunkSize: 1024 });

  if (signed) {
    const entries = Object.entries(files).map(([name, f]) => ({ name, cid: f.root }) as unknown as IPFSEntry);
    const cidOpts = { version: 1 as const, base: "base32" as const };
    const signature = {
      version: 1,
      cid: cidOpts,
      signature_protocol: "ECDSA_256",
      signature: await wallet.signMessage(serializeIpfsDirectory(entries, cidOpts))
    };
    files["signature.json"] = await unixfsFile(text(JSON.stringify(signature)), { chunkSize: 4096 });
  }

  const dir = await directory(Object.entries(files).map(([name, f]) => ({ name, cid: f.root, size: f.tsize })));
  const dirCid = dir.cid.toString();
  const listed = Object.keys(files).filter((name) => !(hideSignature && name === "signature.json"));
  const routes: Record<string, () => Response> = {
    [`${GATEWAY}/ipfs/${dirCid}?format=raw`]: () => new Response(Buffer.from(dir.bytes)),
    [`${MIRROR}/${dirCid}/`]: () =>
      new Response(JSON.stringify(listed.map((name) => ({ name, size: files[name].content.length }))))
  };
  for (const [name, f] of Object.entries(files)) {
    routes[`${MIRROR}/${dirCid}/${name}`] = () => new Response(Buffer.from(f.content));
    for (const b of f.blocks) routes[`${GATEWAY}/ipfs/${b.cid}?format=raw`] = () => new Response(Buffer.from(b.bytes));
  }
  return { dirCid, routes, files };
}

function repository(): DappnodeRepository {
  return new DappnodeRepository(
    [GATEWAY],
    new JsonRpcProvider(),
    { baseUrl: MIRROR, timeoutMs: 1000, maxBytes: 1024 * 1024 },
    () => true,
    () => undefined,
    { sleep: async () => undefined }
  );
}

describe("Release signatures of mirror releases", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("does not trust an unsigned release because it came from the mirror", async () => {
    const r = await mirrorRelease({ signed: false });
    mockFetch(r.routes);

    const release = await repository().getPkgRelease({ dnpNameOrHash: r.dirCid, trustedKeys, os: "x64" });

    expect(release.manifest.name).to.equal(DNP_NAME);
    expect(release.signatureStatus.status).to.equal(ReleaseSignatureStatusCode.notSigned);
    expect(release.signedSafe).to.equal(false);
  });

  it("accepts a mirror release signed by a trusted key", async () => {
    const r = await mirrorRelease({ signed: true });
    const requests = mockFetch(r.routes);

    const release = await repository().getPkgRelease({ dnpNameOrHash: r.dirCid, trustedKeys, os: "x64" });

    expect(release.signatureStatus.status).to.equal(ReleaseSignatureStatusCode.signedByKnownKey);
    expect(release.signedSafe).to.equal(true);
    // Release files still come from the mirror
    expect(requests).to.include(`${MIRROR}/${r.dirCid}/dappnode_package.json`);
    expect(requests.filter((url) => url.endsWith("?format=car"))).to.deep.equal([]);
  });

  it("finds the signature even when the mirror listing leaves it out", async () => {
    const r = await mirrorRelease({ signed: true, hideSignature: true });
    mockFetch(r.routes);

    const release = await repository().getPkgRelease({ dnpNameOrHash: r.dirCid, trustedKeys, os: "x64" });

    expect(release.signatureStatus.status).to.equal(ReleaseSignatureStatusCode.signedByKnownKey);
  });
});
