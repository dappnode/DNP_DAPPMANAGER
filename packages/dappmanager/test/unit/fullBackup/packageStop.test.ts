import { expect } from "chai";
import * as db from "@dappnode/db";
import { withComposeLock } from "@dappnode/dockerapi";
import { InstalledPackageData, PackageContainer } from "@dappnode/types";
import { getDockerComposePath } from "@dappnode/utils";
import { PackageStopDocker, stopPackageForBackup } from "../../../src/fullBackup/packageStop.js";

const dnpName = "web3signer.dnp.dappnode.eth";

function container(serviceName: string, state: PackageContainer["state"]): PackageContainer {
  return {
    containerName: `DAppNodePackage-${serviceName}.${dnpName}`,
    serviceName,
    dnpName,
    state,
    running: state === "running"
  } as unknown as PackageContainer;
}

function installedPkg(states: Record<string, PackageContainer["state"]>): InstalledPackageData {
  const containers = Object.entries(states).map(([serviceName, state]) => container(serviceName, state));
  return { dnpName, isCore: false, containers } as unknown as InstalledPackageData;
}

/** A fake docker that keeps the state of the containers and records the compose calls */
function fakeDocker(pkg: InstalledPackageData, events: string[], overrides: Partial<PackageStopDocker> = {}) {
  let current = pkg;
  const setState = (services: string[] | undefined, state: PackageContainer["state"]): void => {
    current = {
      ...current,
      containers: current.containers.map((c) =>
        !services || services.includes(c.serviceName) ? container(c.serviceName, state) : c
      )
    };
  };
  const docker: PackageStopDocker = {
    composeStop: async (_dcPath, options) => {
      events.push(`stop ${JSON.stringify(options)}`);
      setState(undefined, "exited");
      return "";
    },
    composeStart: async (_dcPath, services) => {
      events.push(`start ${services?.join(" ")}`);
      setState(services, "running");
      return "";
    },
    listPackage: async () => current,
    ...overrides
  };
  return docker;
}

describe("fullBackup / stopPackageForBackup", () => {
  beforeEach(() => db.clearMainDb());
  after(() => db.clearMainDb());

  it("restarts only the services that were running, in one compose call", async () => {
    // A one-shot migration container that exited and a service the user stopped
    const pkg = installedPkg({ flyway: "exited", postgres: "running", signer: "running", brain: "exited" });
    const events: string[] = [];
    const restart = await stopPackageForBackup(pkg, fakeDocker(pkg, events));
    expect(events).to.deep.equal(["stop {}"]);

    await restart?.();
    expect(events).to.deep.equal(["stop {}", "start postgres signer"]);
  });

  it("stops a restarting container too, and starts it again", async () => {
    const pkg = installedPkg({ signer: "restarting" });
    const events: string[] = [];
    const restart = await stopPackageForBackup(pkg, fakeDocker(pkg, events));
    await restart?.();
    expect(events).to.deep.equal(["stop {}", "start signer"]);
  });

  it("leaves the package to be started later if it can't be restarted", async () => {
    db.clearMainDb();
    const docker = fakeDocker(installedPkg({ signer: "running" }), [], {
      composeStart: async () => {
        throw Error("docker compose start failed");
      }
    });
    const restart = await stopPackageForBackup(installedPkg({ signer: "running" }), docker, {
      startIfInterrupted: true
    });
    expect(db.pendingStarts.getInterrupted()).to.deep.equal({});
    const error = await restart?.().catch((e) => e);
    expect(error?.message).to.include("docker compose start failed");
    expect(db.pendingStarts.getInterrupted()[dnpName].services).to.deep.equal(["signer"]);
  });

  it("keeps what another operation left to start", async () => {
    db.clearMainDb();
    db.pendingStarts.set(dnpName, { services: ["signer"], reason: "switch", newClient: "other.dnp.dappnode.eth" });
    const pkg = installedPkg({ signer: "running" });
    const restart = await stopPackageForBackup(pkg, fakeDocker(pkg, []), { startIfInterrupted: true });
    await restart?.();
    expect(db.pendingStarts.get(dnpName)?.reason).to.equal("switch");
    db.clearMainDb();
  });

  it("records what has to be started if the dappmanager restarts, only when asked to", async () => {
    db.clearMainDb();
    for (const startIfInterrupted of [true, false]) {
      const pkg = installedPkg({ flyway: "exited", postgres: "running", signer: "running" });
      const recorded: (string[] | undefined)[] = [];
      const events: string[] = [];
      const base = fakeDocker(pkg, events);
      const docker = fakeDocker(pkg, events, {
        composeStop: async (dcPath, options) => {
          recorded.push(db.pendingStarts.get(dnpName)?.services);
          return base.composeStop(dcPath, options);
        },
        listPackage: base.listPackage
      });
      const restart = await stopPackageForBackup(pkg, docker, { startIfInterrupted });
      expect(recorded).to.deep.equal([startIfInterrupted ? ["postgres", "signer"] : undefined]);

      await restart?.();
      expect(db.pendingStarts.get(dnpName)).to.equal(undefined);
    }
  });

  it("passes the longest dockerTimeout of the package", async () => {
    const pkg = installedPkg({ postgres: "running", signer: "running" });
    pkg.containers[0].dockerTimeout = 30;
    pkg.containers[1].dockerTimeout = 120;
    const events: string[] = [];
    await stopPackageForBackup(pkg, fakeDocker(pkg, events));
    expect(events).to.deep.equal(['stop {"timeout":120}']);
  });

  it("returns null without stopping anything when nothing was running", async () => {
    const pkg = installedPkg({ flyway: "exited", signer: "exited" });
    const events: string[] = [];
    expect(await stopPackageForBackup(pkg, fakeDocker(pkg, events))).to.equal(null);
    expect(events).to.deep.equal([]);
  });

  it("starts again what a stop that failed part-way took down", async () => {
    const pkg = installedPkg({ postgres: "running", signer: "running" });
    const events: string[] = [];
    const docker = fakeDocker(pkg, events, {
      composeStop: async () => {
        events.push("stop");
        throw Error("timeout stopping postgres");
      }
    });
    try {
      await stopPackageForBackup(pkg, docker);
      throw Error("Expected an error");
    } catch (e) {
      expect((e as Error).message).to.equal("timeout stopping postgres");
    }
    expect(events).to.deep.equal(["stop", "start postgres signer"]);
  });

  it("says so when the package could not be started again either", async () => {
    const pkg = installedPkg({ signer: "running" });
    const docker = fakeDocker(pkg, [], {
      composeStop: async () => {
        throw Error("timeout stopping signer");
      },
      composeStart: async () => {
        throw Error("docker is down");
      }
    });
    try {
      await stopPackageForBackup(pkg, docker);
      throw Error("Expected an error");
    } catch (e) {
      expect((e as Error).message)
        .to.include("timeout stopping signer")
        .and.include("could not be started again")
        .and.include("docker is down");
    }
  });

  it("fails if a container still runs after the stop", async () => {
    const pkg = installedPkg({ postgres: "running", signer: "running" });
    let listed = pkg;
    const events: string[] = [];
    const docker = fakeDocker(pkg, events, {
      // The stop reports success but the signer was not stopped
      composeStop: async () => {
        listed = installedPkg({ postgres: "exited", signer: "running" });
        return "";
      },
      listPackage: async () => listed
    });
    try {
      await stopPackageForBackup(pkg, docker);
      throw Error("Expected an error");
    } catch (e) {
      expect((e as Error).message).to.equal("these services are still running: signer");
    }
    expect(events).to.deep.equal(["start postgres signer"]);
  });

  it("stops a package that was started after it was listed as stopped", async () => {
    const events: string[] = [];
    const docker = fakeDocker(installedPkg({ signer: "running" }), events);
    await stopPackageForBackup(installedPkg({ signer: "exited" }), docker);
    expect(events).to.deep.equal(["stop {}"]);
  });

  it("waits for the operation in progress, which may start the package", async () => {
    const pkg = installedPkg({ signer: "running" });
    const events: string[] = [];
    let stopped: Promise<unknown> | undefined;
    await withComposeLock(getDockerComposePath(dnpName, false), async () => {
      await Promise.resolve();
      stopped = stopPackageForBackup(pkg, fakeDocker(pkg, events));
      await new Promise((resolve) => setTimeout(resolve, 10));
      events.push("up");
    });
    await stopped;
    expect(events).to.deep.equal(["up", "stop {}"]);
  });

  it("does not start a package that the user started, stopped or removed meanwhile", async () => {
    for (const startIfInterrupted of [true, false]) {
      const pkg = installedPkg({ signer: "running" });
      const events: string[] = [];
      const restart = await stopPackageForBackup(pkg, fakeDocker(pkg, events), { startIfInterrupted });
      db.forgetServicesToStart(dnpName);
      await restart?.();
      expect(events).to.deep.equal(["stop {}"]);
    }
  });

  it("does not start a client that is being replaced since", async () => {
    const pkg = installedPkg({ signer: "running" });
    const events: string[] = [];
    const restart = await stopPackageForBackup(pkg, fakeDocker(pkg, events), { startIfInterrupted: true });
    db.pendingStarts.set(dnpName, { services: ["signer"], reason: "switch", newClient: "other.dnp.dappnode.eth" });
    await restart?.();
    expect(events).to.deep.equal(["stop {}"]);
    expect(db.pendingStarts.get(dnpName)?.reason).to.equal("switch");
  });

  it("keeps the record of a client change that starts while the package is started", async () => {
    for (const isStarted of [true, false]) {
      const pkg = installedPkg({ signer: "running" });
      const docker = fakeDocker(pkg, [], {
        composeStart: async () => {
          const newClient = "other.dnp.dappnode.eth";
          db.pendingStarts.set(dnpName, { services: ["signer"], reason: "switch", newClient });
          if (!isStarted) throw Error("port is already allocated");
          return "";
        }
      });
      const restart = await stopPackageForBackup(pkg, docker, { startIfInterrupted: true });
      await restart?.().catch(() => undefined);
      expect(db.pendingStarts.get(dnpName)?.reason).to.equal("switch");
      expect(db.pendingStarts.getInterrupted()).to.deep.equal({});
      db.clearMainDb();
    }
  });

  it("leaves the package to be started later if another operation of it takes too long", async () => {
    const pkg = installedPkg({ signer: "running" });
    const restart = await stopPackageForBackup(pkg, fakeDocker(pkg, []), { startIfInterrupted: true });
    let release = (): void => undefined;
    const operation = withComposeLock(
      getDockerComposePath(dnpName, false),
      () => new Promise<void>((resolve) => (release = resolve))
    );
    const { setTimeout } = globalThis;
    // The time it waits at most passes at once
    globalThis.setTimeout = ((fn: () => void) => setTimeout(fn, 1)) as unknown as typeof setTimeout;
    const error = await restart?.().then(
      () => null,
      (e) => e
    );
    globalThis.setTimeout = setTimeout;
    release();
    await operation;
    expect(error?.message).to.include("still in progress");
    expect(db.pendingStarts.getInterrupted()[dnpName]?.services).to.deep.equal(["signer"]);
  });

  it("starts also what an interrupted operation left to start", async () => {
    db.pendingStarts.set(dnpName, { services: ["postgres"], reason: "install" });
    db.pendingStarts.setInterrupted(dnpName);
    const pkg = installedPkg({ postgres: "exited", signer: "running" });
    const events: string[] = [];
    const restart = await stopPackageForBackup(pkg, fakeDocker(pkg, events), { startIfInterrupted: true });
    // Not while its data is copied
    expect(db.pendingStarts.getInterrupted()).to.deep.equal({});
    await restart?.();
    expect(events).to.deep.equal(["stop {}", "start signer postgres"]);
    expect(db.pendingStarts.get(dnpName)).to.equal(undefined);
  });

  describe("a package that is left stopped", () => {
    const pendingStart = { services: ["signer"], reason: "switch", newClient: "other.dnp.dappnode.eth" } as const;

    it("forgets what is recorded while it's being stopped, until the operation fails", async () => {
      const pkg = installedPkg({ signer: "running" });
      const events: string[] = [];
      const base = fakeDocker(pkg, events);
      const docker: PackageStopDocker = {
        ...base,
        composeStop: async (dcPath, options) => {
          // A client change still reads that it runs
          db.pendingStarts.set(dnpName, { ...pendingStart, services: ["signer"] });
          return base.composeStop(dcPath, options);
        }
      };
      const restart = await stopPackageForBackup(pkg, docker, { keepStopped: true });
      expect(db.pendingStarts.get(dnpName)).to.equal(undefined);

      await restart?.();
      expect(events).to.deep.equal(["stop {}", "start signer"]);
      expect(db.pendingStarts.getInterrupted()[dnpName]).to.deep.include(pendingStart);
    });

    it("forgets what is recorded of a package that is already stopped, until the operation fails", async () => {
      const pkg = installedPkg({ signer: "exited" });
      const events: string[] = [];
      db.pendingStarts.set(dnpName, { ...pendingStart, services: ["signer"] });
      const restart = await stopPackageForBackup(pkg, fakeDocker(pkg, events), { keepStopped: true });
      expect(db.pendingStarts.get(dnpName)).to.equal(undefined);

      await restart?.();
      expect(events).to.deep.equal([]);
      expect(db.pendingStarts.getInterrupted()[dnpName]).to.deep.include(pendingStart);
    });

    it("is not started if the operation fails and the user was stopping it too", async () => {
      const pkg = installedPkg({ signer: "running" });
      const events: string[] = [];
      const base = fakeDocker(pkg, events);
      const docker: PackageStopDocker = {
        ...base,
        composeStop: async (dcPath, options) => {
          db.forgetServicesToStart(dnpName);
          return base.composeStop(dcPath, options);
        }
      };
      const restart = await stopPackageForBackup(pkg, docker, { keepStopped: true });
      await restart?.();
      expect(events).to.deep.equal(["stop {}"]);
    });

    it("is not started if the operation fails after the user has started or stopped it", async () => {
      const pkg = installedPkg({ signer: "running" });
      const events: string[] = [];
      const restart = await stopPackageForBackup(pkg, fakeDocker(pkg, events), { keepStopped: true });
      db.forgetServicesToStart(dnpName);
      await restart?.();
      expect(events).to.deep.equal(["stop {}"]);
    });
  });
});
