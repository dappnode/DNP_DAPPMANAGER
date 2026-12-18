import "mocha";
import { expect } from "chai";
import {
  buildEthRpcEndpoints,
  getEthRpcEndpointHost,
  getEthRpcEndpointId,
  parseUserEthRpcUrl
} from "../../../src/utils/ethRpcEndpoints.js";

describe("utils / ethRpcEndpoints", () => {
  describe("parseUserEthRpcUrl", () => {
    it("accepts http and https URLs and trims them", () => {
      expect(parseUserEthRpcUrl("  http://192.168.1.10:8545 ")).to.equal("http://192.168.1.10:8545/");
      expect(parseUserEthRpcUrl("https://rpc.example.com/v3/my-api-key")).to.equal(
        "https://rpc.example.com/v3/my-api-key"
      );
    });

    it("rejects WebSocket URLs with a specific message", () => {
      expect(() => parseUserEthRpcUrl("wss://rpc.example.com/v3/my-api-key")).to.throw(
        "WebSocket URLs are not supported"
      );
    });

    for (const input of ["", "not a url", "ftp://rpc.example.com/my-api-key", "rpc.example.com/my-api-key"]) {
      it(`rejects "${input}" without echoing it`, () => {
        let message = "";
        try {
          parseUserEthRpcUrl(input);
        } catch (e) {
          message = (e as Error).message;
        }
        expect(message).to.not.equal("");
        expect(message).to.not.include("my-api-key");
      });
    }
  });

  it("identifies an endpoint without revealing its URL", () => {
    const url = "https://rpc.example.com/v3/my-api-key";
    const id = getEthRpcEndpointId(url);

    expect(id).to.match(/^[0-9a-f]{12}$/);
    expect(id).to.equal(getEthRpcEndpointId(url));
    expect(id).to.not.equal(getEthRpcEndpointId(url + "2"));
    expect(getEthRpcEndpointHost(url)).to.equal("rpc.example.com");
    expect(getEthRpcEndpointHost("http://192.168.1.10:8545/")).to.equal("192.168.1.10:8545");
  });

  it("orders endpoints local, user, fallback and sends the headers to the fallback only", () => {
    const endpoints = buildEthRpcEndpoints({
      localUrl: "http://execution.local:8545",
      localBeaconchainUrl: "http://beacon.local:3500",
      userUrls: ["https://rpc.example.com/v3/my-api-key", "http://192.168.1.10:8545/"],
      fallbackUrl: "https://fallback.example.com",
      fallbackHeaders: { "x-dappmanager-version": "1.2.3" }
    });

    expect(endpoints.map(({ type, label, headers }) => ({ type, label, headers }))).to.deep.equal([
      { type: "local", label: "Local node", headers: undefined },
      { type: "user", label: "Custom node (rpc.example.com)", headers: undefined },
      { type: "user", label: "Custom node (192.168.1.10:8545)", headers: undefined },
      { type: "remote", label: "Dappnode fallback", headers: { "x-dappmanager-version": "1.2.3" } }
    ]);
    expect(endpoints.map(({ label }) => label).join()).to.not.include("my-api-key");
  });
});
