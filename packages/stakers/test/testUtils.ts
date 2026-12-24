import fs from "fs";
import os from "os";
import path from "path";
import * as db from "@dappnode/db";
import { docker } from "@dappnode/dockerapi";
import { ComposeEditor } from "@dappnode/dockercompose";
import { DappnodeInstaller } from "@dappnode/installer";
import { params } from "@dappnode/params";
import { Compose, ContainerState } from "@dappnode/types";
import { disconnectDocker } from "../../dockerApi/test/disconnectDocker.js";

/**
 * Keeps the state of each container in a file: `<states dir>/<dnpName>/<serviceName>`, and the compose
 * file it was created with in another one: `<created dir>/<dnpName>/<serviceName>`.
 * Logs the `docker compose` commands. Fails to start the package in the `fail` file, and to
 * recreate the one in the `failToRecreate` file
 */
const fakeDockerScript = (dir: string): string => `#!/bin/sh
# docker compose -f <composePath> <subcommand> [flags] [services]
shift 2
states="${dir}/states/$(basename "$(dirname "$1")")"
dnpName="$(basename "$(dirname "$1")")"
composePath="$1"
shift
echo "$dnpName $*" >> "${dir}/commands"
# What a dappmanager restart leaves if it happens right before or right after a command
snapshot() {
  to="${dir}/snapshots/$(ls "${dir}/snapshots" | wc -l)"
  mkdir "$to" && cp -r "${dir}/states" "${dir}/created" "${dir}/repo" "$to" && cp "${params.DB_MAIN_PATH}" "$to/maindb.json"
}
if [ -d "${dir}/snapshots" ]; then snapshot; trap snapshot EXIT; fi
noStart=""; force=""; services=""
subcommand="$1"
shift
for arg in "$@"; do
  case "$arg" in
    --no-start) noStart=1 ;;
    --force-recreate) force=1 ;;
    --*) ;;
    *) services="$services $arg" ;;
  esac
done
cd "$states" || exit 1
if [ -n "$force" ] && [ -s "${dir}/failToRecreate" ] && [ "$dnpName" = "$(cat "${dir}/failToRecreate")" ]; then
  echo "cannot stop container" >&2; exit 1
fi
created="${dir}/created/$dnpName"
mkdir -p "$created"
if [ "$subcommand" = "up" ]; then
  for service in \${services:-*}; do
    # It's recreated if its settings changed
    if [ -n "$force" ] || { [ -z "$noStart" ] && ! grep -v "^# " "$created/$service" 2>/dev/null | cmp -s - "$composePath"; }; then
      { cat "$composePath"; echo "# $(date +%s%N)"; } > "$created/$service"
    fi
    if [ -n "$noStart" ]; then
      if [ -n "$force" ]; then echo created > "$service"; fi
    else
      echo running > "$service"
      # One service has been started when it fails
      if [ -s "${dir}/fail" ] && [ "$dnpName" = "$(cat "${dir}/fail")" ]; then echo "port is already allocated" >&2; exit 1; fi
    fi
  done
fi
`;

/** A node with a fake docker: packages have a compose file and containers with a state */
export class FakeNode {
  private readonly dir = fs.mkdtempSync(path.join(os.tmpdir(), "stakers-"));
  private readonly original = {
    PATH: process.env.PATH,
    REPO_DIR: params.REPO_DIR,
    listContainers: docker.listContainers,
    getContainer: docker.getContainer,
    getNetwork: docker.getNetwork,
    fetch: globalThis.fetch
  };

  /**
   * Aliases of each container by network: `containerNetworks[containerName][networkName]`. Once a command
   * has created the container they are the ones of its compose file, see `updateContainerNetworks`
   */
  readonly containerNetworks: Record<string, Record<string, string[]>> = {};
  /** Containers connected and disconnected so far: "connect <networkName> <containerName>" */
  readonly networkCalls: string[] = [];
  /** Compose file that the networks of each container were read from, by container name */
  private readonly createdWith: Record<string, string> = {};
  private readonly reconnectDocker = disconnectDocker();

  /** Can't download any package */
  readonly dappnodeInstaller = {
    getReleasesResolved: async () => {
      throw Error("download failed");
    }
  } as unknown as DappnodeInstaller;

  constructor() {
    db.clearMainDb();
    db.clearCacheDb();
    fs.mkdirSync(path.join(this.dir, "states"));
    fs.mkdirSync(path.join(this.dir, "created"));
    fs.writeFileSync(path.join(this.dir, "commands"), "");
    fs.writeFileSync(path.join(this.dir, "docker"), fakeDockerScript(this.dir), { mode: 0o755 });
    process.env.PATH = `${this.dir}:${this.original.PATH}`;
    params.REPO_DIR = path.join(this.dir, "repo");
    docker.listContainers = (async () => this.listContainers()) as unknown as typeof docker.listContainers;
    docker.getContainer = ((name: string) => ({
      inspect: async () => ({
        NetworkSettings: {
          Networks: Object.fromEntries(
            Object.entries(this.updateContainerNetworks(name)).map(([networkName, Aliases]) => [
              networkName,
              { Aliases }
            ])
          )
        }
      })
    })) as unknown as typeof docker.getContainer;
    docker.getNetwork = this.getNetwork.bind(this) as unknown as typeof docker.getNetwork;
    // The premium package is not installed
    globalThis.fetch = async () => {
      throw Error("fetch failed");
    };
  }

  restore(): void {
    docker.listContainers = this.original.listContainers;
    docker.getContainer = this.original.getContainer;
    docker.getNetwork = this.original.getNetwork;
    this.reconnectDocker();
    globalThis.fetch = this.original.fetch;
    process.env.PATH = this.original.PATH;
    params.REPO_DIR = this.original.REPO_DIR;
    fs.rmSync(this.dir, { recursive: true, force: true });
  }

  addPackage(dnpName: string, containers: Record<string, ContainerState>, compose: Partial<Compose> = {}): void {
    const services = Object.fromEntries(
      Object.keys(containers).map((serviceName) => [
        serviceName,
        {
          image: `${serviceName}.${dnpName}:0.1.0`,
          container_name: this.containerName(dnpName, serviceName),
          networks: { [params.DOCKER_PRIVATE_NETWORK_NAME]: { aliases: [`${serviceName}.${dnpName}`] } },
          ...compose.services?.[serviceName]
        }
      ])
    );
    new ComposeEditor({
      version: "3.5",
      networks: { [params.DOCKER_PRIVATE_NETWORK_NAME]: { external: true } },
      ...compose,
      services
    }).writeTo(ComposeEditor.getComposePath(dnpName, false));

    for (const [serviceName, state] of Object.entries(containers)) this.setState(dnpName, serviceName, state);
  }

  setState(dnpName: string, serviceName: string, state: ContainerState): void {
    fs.mkdirSync(this.statesDir(dnpName), { recursive: true });
    fs.writeFileSync(path.join(this.statesDir(dnpName), serviceName), state);
  }

  /** State of each container of a package, by service name */
  states(dnpName: string): Record<string, string> {
    return Object.fromEntries(
      fs
        .readdirSync(this.statesDir(dnpName))
        .map((name) => [name, fs.readFileSync(path.join(this.statesDir(dnpName), name), "utf8").trim()])
    );
  }

  /** Starting the services of this package fails after the first one */
  failToStart(dnpName: string): void {
    fs.writeFileSync(path.join(this.dir, "fail"), dnpName);
  }

  /** The containers of this package can't be recreated, so they are not stopped */
  failToRecreate(dnpName: string): void {
    fs.writeFileSync(path.join(this.dir, "failToRecreate"), dnpName);
  }

  /** `docker compose` commands run so far: "<dnpName> <subcommand> <arguments>" */
  commands(): string[] {
    return fs.readFileSync(path.join(this.dir, "commands"), "utf8").split("\n").filter(Boolean);
  }

  /** Aliases of a service in the compose file, by network */
  composeAliases(dnpName: string, serviceName: string): Record<string, string[] | undefined> {
    const compose = new ComposeEditor(ComposeEditor.readFrom(ComposeEditor.getComposePath(dnpName, false)));
    const networks = compose.services()[serviceName].getNetworks();
    return Object.fromEntries(Object.entries(networks).map(([name, { aliases }]) => [name, aliases]));
  }

  /**
   * Runs a change, and returns the number of moments at which `restartAt` can interrupt it. The last
   * one is after its end
   */
  async recordRestarts(change: () => Promise<void>): Promise<number> {
    const snapshotsDir = path.join(this.dir, "snapshots");
    fs.mkdirSync(snapshotsDir);
    // An error is one of the ways a change can end
    await change().catch(() => undefined);
    const count = fs.readdirSync(snapshotsDir).length;
    const lastDir = path.join(snapshotsDir, String(count));
    for (const name of ["states", "created", "repo"])
      fs.cpSync(path.join(this.dir, name), path.join(lastDir, name), { recursive: true });
    fs.copyFileSync(params.DB_MAIN_PATH, path.join(lastDir, "maindb.json"));
    // To not record the commands that follow
    fs.renameSync(snapshotsDir, path.join(this.dir, "restarts"));
    return count + 1;
  }

  /** Leaves the node as if the dappmanager had restarted during the recorded change, and nothing had run since */
  restartAt(index: number): void {
    const snapshotDir = path.join(this.dir, "restarts", String(index));
    for (const name of ["states", "created", "repo"]) {
      fs.rmSync(path.join(this.dir, name), { recursive: true, force: true });
      fs.cpSync(path.join(snapshotDir, name), path.join(this.dir, name), { recursive: true });
    }
    const { "pending-starts": pendingStarts = {}, ...mainDb } = JSON.parse(
      fs.readFileSync(path.join(snapshotDir, "maindb.json"), "utf8")
    );
    db.clearMainDb();
    db.writeMainDbKeysRaw(mainDb);
    setInterrupted(pendingStarts);
    // They are read again from the compose file of each container
    for (const networksOrFile of [this.containerNetworks, this.createdWith])
      for (const name of Object.keys(networksOrFile)) delete networksOrFile[name];
  }

  containerName(dnpName: string, serviceName: string): string {
    return `DAppNodePackage-${serviceName}.${dnpName}`;
  }

  private statesDir(dnpName: string): string {
    return path.join(this.dir, "states", dnpName);
  }

  /** Removes the containers of a package and keeps its compose file, as an install that fails does */
  removeContainers(dnpName: string): void {
    fs.rmSync(this.statesDir(dnpName), { recursive: true, force: true });
  }

  /** A container that has been recreated has only the networks of its compose file */
  private updateContainerNetworks(containerName: string): Record<string, string[]> {
    const networks = (this.containerNetworks[containerName] ??= {});
    const [, serviceName, dnpName] = /^DAppNodePackage-([^.]+)\.(.+)$/.exec(containerName) ?? [];
    const createdPath = path.join(this.dir, "created", dnpName, serviceName);
    const createdWith = fs.existsSync(createdPath) ? fs.readFileSync(createdPath, "utf8") : undefined;
    if (!createdWith || createdWith === this.createdWith[containerName]) return networks;

    this.createdWith[containerName] = createdWith;
    const services = new ComposeEditor(ComposeEditor.readFrom(createdPath)).services();
    return (this.containerNetworks[containerName] = Object.fromEntries(
      Object.entries(services[serviceName].getNetworks()).map(([name, { aliases = [] }]) => [
        name,
        [serviceName, ...aliases]
      ])
    ));
  }

  /** Same behaviour as docker: a container has to be disconnected before it's connected with other aliases */
  private getNetwork(networkName: string): unknown {
    return {
      connect: async ({ Container, EndpointConfig }: { Container: string; EndpointConfig: { Aliases: string[] } }) => {
        const networks = this.updateContainerNetworks(Container);
        if (networks[networkName]) throw Error(`endpoint with name ${Container} already exists in ${networkName}`);
        networks[networkName] = EndpointConfig.Aliases;
        this.networkCalls.push(`connect ${networkName} ${Container}`);
      },
      disconnect: async ({ Container }: { Container: string }) => {
        delete this.updateContainerNetworks(Container)[networkName];
        this.networkCalls.push(`disconnect ${networkName} ${Container}`);
      }
    };
  }

  private listContainers(): unknown[] {
    return fs.readdirSync(path.join(this.dir, "states")).flatMap((dnpName) =>
      Object.entries(this.states(dnpName)).map(([serviceName, State]) => ({
        Id: this.containerName(dnpName, serviceName),
        Names: [`/${this.containerName(dnpName, serviceName)}`],
        Image: `${serviceName}.${dnpName}:0.1.0`,
        Labels: {
          "dappnode.dnp.dnpName": dnpName,
          "dappnode.dnp.serviceName": serviceName,
          "dappnode.dnp.version": "9.0.0"
        },
        Ports: [],
        Mounts: [],
        State,
        Status: State,
        NetworkSettings: { Networks: {} }
      }))
    );
  }
}

/** Stores the pending starts as if a previous run of the dappmanager had recorded them */
export function setInterrupted(pendingStarts: Record<string, Omit<db.PendingStart, "runId">>): void {
  db.writeMainDbKeysRaw({
    "pending-starts": Object.fromEntries(
      Object.entries(pendingStarts).map(([dnpName, pendingStart]) => [dnpName, { ...pendingStart, runId: "previous" }])
    )
  });
}
