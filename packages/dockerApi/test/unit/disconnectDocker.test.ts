import "mocha";
import { expect } from "chai";
import { docker } from "../../src/api/docker.js";
import { disconnectDocker } from "../disconnectDocker.js";

describe("disconnectDocker", () => {
  const modem = docker.modem as { socketPath?: string; socketPathCache?: string };

  // Never reaches the docker of this machine: this socket does not exist either
  for (const usedSocket of [undefined, "/nonexistent/used.sock"])
    it(`Makes every request fail, ${usedSocket ? "also after" : "before"} the first request of the client`, async () => {
      const { socketPath, socketPathCache } = modem;
      const { DOCKER_HOST } = process.env;
      modem.socketPathCache = usedSocket;
      const reconnect = disconnectDocker(docker);
      try {
        for (const request of [() => docker.listImages(), () => docker.getContainer("name").remove()]) {
          const error = await request().then(
            () => null,
            (e) => e
          );
          expect(error?.message).to.include("ENOENT").and.include("/nonexistent/docker.sock");
        }
        expect(process.env.DOCKER_HOST).to.equal("unix:///nonexistent/docker.sock");
      } finally {
        reconnect();
      }
      expect(modem.socketPath).to.equal(socketPath);
      expect(modem.socketPathCache).to.equal(usedSocket);
      expect(process.env.DOCKER_HOST).to.equal(DOCKER_HOST);
      modem.socketPathCache = socketPathCache;
    });
});
