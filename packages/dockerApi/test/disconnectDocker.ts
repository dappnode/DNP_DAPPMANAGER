import { docker } from "@dappnode/dockerapi";

const NO_SOCKET = "/nonexistent/docker.sock";

/**
 * To use in every test that replaces methods of the docker client: a call that is not replaced fails,
 * instead of reaching the docker of the machine that runs the tests. The same for the `docker` command
 *
 * @returns how to undo it
 */
export function disconnectDocker(client: { modem: unknown } = docker): () => void {
  // The client keeps the socket of its first request in `socketPathCache`
  const modem = client.modem as { socketPath?: string; socketPathCache?: string };
  const { socketPath, socketPathCache } = modem;
  const { DOCKER_HOST } = process.env;
  modem.socketPath = NO_SOCKET;
  modem.socketPathCache = undefined;
  process.env.DOCKER_HOST = `unix://${NO_SOCKET}`;

  return () => {
    modem.socketPath = socketPath;
    modem.socketPathCache = socketPathCache;
    if (DOCKER_HOST === undefined) delete process.env.DOCKER_HOST;
    else process.env.DOCKER_HOST = DOCKER_HOST;
  };
}
