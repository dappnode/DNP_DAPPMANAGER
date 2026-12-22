import "mocha";
import { expect } from "chai";
import { maxLength } from "../../src/params.js";
import { logSafeObjects } from "../../src/logSafeObjects.js";

describe("Util: logs", () => {
  it("Should trim a first level base64 string", () => {
    expect(
      logSafeObjects({
        normal: "normal",
        dataurl: "data:text/plain;base64,SGVsbG8sIFdvcmxkIQ%3D%3D"
      })
    ).to.deep.equal({
      normal: "normal",
      dataurl: "data:text/plain"
    });
  });

  it("Should trim a deep key base64 string", () => {
    expect(
      logSafeObjects({
        normal: "normal",
        person: {
          name: "Mike",
          relative: {
            avatar: "data:text/plain;base64,SGVsbG8sIFdvcmxkIQ%3D%3D"
          }
        }
      })
    ).to.deep.equal({
      normal: "normal",
      person: {
        name: "Mike",
        relative: {
          avatar: "data:text/plain"
        }
      }
    });
  });

  it("Should hide a first level private key", () => {
    expect(
      logSafeObjects({
        RTL_PASSWORD: "super-password",
        SECRET_PHRASE: "black cheese robin door",
        PRIVATE_KEY: "8986182398162471627461892763891726398124123123213",
        apiKey: "sk-secret",
        AUTHORIZATION: "Bearer secret",
        NORMAL: "value"
      })
    ).to.deep.equal({
      RTL_PASSWORD: "**********",
      SECRET_PHRASE: "**********",
      PRIVATE_KEY: "**********",
      apiKey: "**********",
      AUTHORIZATION: "**********",
      NORMAL: "value"
    });
  });

  it("Should hide deep keys that are sensitive", () => {
    expect(
      logSafeObjects({
        PRIVATE_WORD: "normal",
        person: {
          name: "Mike",
          relative: {
            NODE_SECRET: "secret",
            color: "blue",
            passwords: {
              FIRST_PASSWORD: "first",
              SECOND_PASSWORD: "second"
            }
          }
        }
      })
    ).to.deep.equal({
      PRIVATE_WORD: "**********",
      person: {
        name: "Mike",
        relative: {
          NODE_SECRET: "**********",
          color: "blue",
          passwords: {
            FIRST_PASSWORD: "**********",
            SECOND_PASSWORD: "**********"
          }
        }
      }
    });
  });

  it("should limit the size of the string object properties", () => {
    const obj = {
      longProp: "1".repeat(2 * maxLength),
      shortProp: "1"
    };
    expect(logSafeObjects(obj)).to.deep.equal({
      longProp: "1".repeat(maxLength),
      shortProp: "1"
    });
  });

  it("should keep an array of objects as an array", () => {
    const obj = {
      a: 1,
      PRIVATE_WORD: "normal"
    };
    expect(logSafeObjects([obj])).to.deep.equal([
      {
        a: 1,
        PRIVATE_WORD: "**********"
      }
    ]);
  });

  it("should treat strings in arrays like any other string", () => {
    expect(
      logSafeObjects({
        apiKeys: ["key-1", "key-2"],
        files: ["data:text/plain;base64,SGVsbG8", "1".repeat(2 * maxLength)],
        ids: ["a", 1, null]
      })
    ).to.deep.equal({
      apiKeys: ["**********", "**********"],
      files: ["data:text/plain", "1".repeat(maxLength)],
      ids: ["a", 1, null]
    });
  });

  it("should hide credentials in URLs and keep the rest of the URL", () => {
    expect(
      logSafeObjects({
        BACKUP_BEACON_NODES: "https://license-hash:@mainnet.beacon.dappnode.io",
        url: "https://dappnode.io/@user"
      })
    ).to.deep.equal({
      BACKUP_BEACON_NODES: "https://**********@mainnet.beacon.dappnode.io",
      url: "https://dappnode.io/@user"
    });
  });
});
