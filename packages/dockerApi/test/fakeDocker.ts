import fs from "fs";
import os from "os";
import path from "path";
import { docker } from "@dappnode/dockerapi";
import { getDockerComposePath, validatePath } from "@dappnode/utils";
import { disconnectDocker } from "./disconnectDocker.js";

/**
 * Replaces docker for a package with one service, whose container is running at first.
 * As the real one, `docker compose up` leaves the container `created` if it can not start it,
 * or if it's called with `--no-start`
 */
export function fakeDocker({
  dnpName,
  serviceName,
  settings,
  labels = {}
}: {
  dnpName: string;
  serviceName: string;
  /** Lines of the service in the compose file, i.e. `ports: ["80:80"]` */
  settings: string;
  labels?: { [label: string]: string };
}): {
  composePath: string;
  getState: () => string;
  /** The container can not start while the compose file includes this text */
  failIfComposeIncludes: (text: string, error: string) => void;
  restore: () => void;
} {
  const originalPath = process.env.PATH;
  const originalListContainers = docker.listContainers;
  const containerName = `DAppNodePackage-${dnpName}`;
  const composePath = getDockerComposePath(dnpName, false);
  const testDir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-docker-"));
  const statePath = path.join(testDir, "state");
  const getState = (): string => fs.readFileSync(statePath, "utf8").trim();

  const writeDocker = (failCommand: string): void =>
    fs.writeFileSync(
      path.join(testDir, "docker"),
      `#!/bin/sh
echo created > ${statePath}
case "$*" in *--no-start*) exit 0;; esac
${failCommand}
echo running > ${statePath}
`,
      { mode: 0o755 }
    );

  validatePath(composePath);
  fs.writeFileSync(
    composePath,
    `
services:
  ${serviceName}:
    image: ${dnpName}:0.1.0
    container_name: ${containerName}
    ${settings}
`
  );
  fs.writeFileSync(statePath, "running");
  writeDocker("");
  process.env.PATH = `${testDir}:${originalPath}`;
  const reconnectDocker = disconnectDocker();
  docker.listContainers = (async () => [
    {
      Id: "1",
      Names: [`/${containerName}`],
      Image: `${dnpName}:0.1.0`,
      Labels: { "com.docker.compose.service": serviceName, ...labels },
      State: getState(),
      Status: "",
      Ports: [],
      Mounts: []
    }
  ]) as unknown as typeof docker.listContainers;

  return {
    composePath,
    getState,
    failIfComposeIncludes: (text, error) =>
      writeDocker(`if grep -qF '${text}' ${composePath}; then echo '${error}' >&2; exit 1; fi`),
    restore: () => {
      process.env.PATH = originalPath;
      docker.listContainers = originalListContainers;
      reconnectDocker();
      fs.rmSync(testDir, { recursive: true, force: true });
      fs.rmSync(path.dirname(composePath), { recursive: true, force: true });
    }
  };
}
