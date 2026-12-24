import "mocha";
import { expect } from "chai";
import sinon from "sinon";
import { Category, ContainerState, Network, Status } from "@dappnode/types";
import {
  Consensus,
  Execution,
  Signer,
  flagStakerConfigChange,
  isStakerConfigChangeRecent,
  isStakerConfigChanging
} from "@dappnode/stakers";
import { formatClientAlert, getSelectedClients } from "../../src/stakingClientsHealth/index.js";
import {
  ClientAlert,
  ClientContainer,
  ClientHistory,
  SelectedClient,
  getClientAlerts
} from "../../src/stakingClientsHealth/getClientAlerts.js";

const execution: SelectedClient = { network: Network.Hoodi, role: "execution", dnpName: "geth-hoodi.dnp.dappnode.eth" };
const consensus: SelectedClient = { network: Network.Hoodi, role: "consensus", dnpName: "teku-hoodi.dnp.dappnode.eth" };
const signer: SelectedClient = { network: Network.Hoodi, role: "signer", dnpName: "web3signer-hoodi.dnp.dappnode.eth" };

function container(serviceName: string, state: ContainerState, restartCount = 0, containerId = serviceName) {
  return { containerId, serviceName, state, restartCount };
}

interface Check {
  containers?: ClientContainer[];
  paused?: boolean;
  selected?: boolean;
}

/** A node with one selected client, checked once a minute */
class Node {
  minute = 0;
  alerted: string[] = [];
  history: Record<string, ClientHistory> = {};
  constructor(private client: SelectedClient) {}

  /** @returns alerts sent, as "minute type" or "minute reason: services" */
  run(minutes: number, getCheck: (minute: number) => Check): string[] {
    const sent: string[] = [];
    for (let i = 0; i < minutes; i++) {
      const { containers, paused = false, selected = true } = getCheck(i);
      const { dnpName } = this.client;
      const result = getClientAlerts({
        now: this.minute * 60 * 1000,
        selected: selected ? [this.client] : [],
        containersByDnp: selected && containers ? { [dnpName]: containers } : {},
        paused: paused ? [dnpName] : [],
        alerted: this.alerted,
        history: this.history
      });
      this.history = result.history;
      for (const alert of result.alerts) {
        this.alerted = alert.type === "triggered" ? [dnpName] : [];
        sent.push(`${this.minute} ${formatSent(alert)}`);
      }
      this.minute++;
    }
    return sent;
  }

  restartDappmanager(): void {
    this.history = {};
  }
}

function formatSent(alert: ClientAlert): string {
  return alert.type === "triggered" ? `${alert.reason}: ${alert.services.join(",")}` : alert.type;
}

const geth = (state: ContainerState, restartCount = 0) => ({ containers: [container("geth", state, restartCount)] });
const up = () => geth("running");
const down = () => geth("exited");

describe("daemons > stakingClientsHealth", () => {
  describe("getClientAlerts", () => {
    it("Sends nothing while the client runs", () => {
      expect(new Node(execution).run(120, up)).to.deep.equal([]);
    });

    it("Sends nothing if the client is down less than 5 minutes", () => {
      const node = new Node(execution);
      expect(node.run(5, down)).to.deep.equal([]);
      expect(node.run(30, up)).to.deep.equal([]);
    });

    it("Sends one alert after 5 minutes down, without repeats, and one when it has been back for 5 minutes", () => {
      const node = new Node(execution);
      expect(node.run(24 * 60, down)).to.deep.equal(["5 stopped: geth"]);
      expect(node.run(60, up)).to.deep.equal(["1445 resolved"]);
      expect(node.run(60, down)).to.deep.equal(["1505 stopped: geth"]);
    });

    it("Alerts about containers that were created and never started", () => {
      expect(new Node(execution).run(10, () => geth("created"))).to.deep.equal(["5 stopped: geth"]);
    });

    it("Names only the services that are down", () => {
      const containers = [container("beacon-chain", "running"), container("validator", "exited")];
      expect(new Node(consensus).run(10, () => ({ containers }))).to.deep.equal(["5 stopped: validator"]);
    });

    it("Alerts about a restart loop once, also when some checks find the container running", () => {
      const node = new Node(execution);
      const sent = node.run(60, (i) => geth(i % 2 ? "running" : "restarting", i));
      expect(sent).to.deep.equal(["6 restarting: geth"]);
      // It does not count as back until it stops restarting
      expect(node.run(60, () => geth("running", 60))).to.deep.equal(["66 resolved"]);
    });

    it("Alerts about a restart loop, not a stopped client, if no check finds the container running", () => {
      expect(new Node(execution).run(60, (i) => geth("restarting", i))).to.deep.equal(["5 restarting: geth"]);
    });

    it("Sends nothing for a single restart by docker or by the user", () => {
      expect(new Node(execution).run(60, (i) => geth("running", i < 10 ? 0 : 1))).to.deep.equal([]);
      expect(new Node(execution).run(60, (i) => geth("running", i < 10 ? 7 : 0))).to.deep.equal([]);
    });

    it("Sends nothing for a container that restarted many times before the first check", () => {
      expect(new Node(execution).run(60, () => geth("running", 500))).to.deep.equal([]);
    });

    it("Ignores a failed inspection of the container", () => {
      const node = new Node(execution);
      const sent = node.run(60, (i) => ({
        containers: [{ ...container("geth", "running", 3), ...(i % 5 === 0 && { restartCount: undefined }) }]
      }));
      expect(sent).to.deep.equal([]);
    });

    it("Does not count the old container while docker compose replaces it", () => {
      const containers = [container("geth", "exited", 0, "old"), container("geth", "running", 0, "new")];
      expect(new Node(execution).run(60, () => ({ containers }))).to.deep.equal([]);
    });

    it("Does not count signer services that exit on their own", () => {
      const others = [container("web3signer", "running"), container("postgres", "running")];
      const exits = [container("flyway", "exited"), container("tracker", "restarting")];
      expect(new Node(signer).run(60, () => ({ containers: [...others, ...exits] }))).to.deep.equal([]);
      const signerDown = [container("web3signer", "exited"), container("postgres", "running"), ...exits];
      expect(new Node(signer).run(60, () => ({ containers: signerDown }))).to.deep.equal(["5 stopped: web3signer"]);
    });

    it("Does not count the Sepolia validator, which may exit on start", () => {
      const containers = [container("beacon-chain", "running"), container("validator", "exited")];
      const sepolia: SelectedClient = { ...consensus, network: Network.Sepolia };
      expect(new Node(sepolia).run(60, () => ({ containers }))).to.deep.equal([]);
    });

    it("Sends nothing during an update, client switch, restore or disk-full stop, however long", () => {
      const node = new Node(execution);
      expect(node.run(4, down)).to.deep.equal([]);
      expect(node.run(120, () => ({ ...down(), paused: true }))).to.deep.equal([]);
      // The delay starts again afterwards
      expect(node.run(10, down)).to.deep.equal(["129 stopped: geth"]);
    });

    it("Keeps the alert open during an operation, and does not dismiss it if the package is being replaced", () => {
      const node = new Node(execution);
      node.run(10, down);
      expect(node.run(10, () => ({ paused: true }))).to.deep.equal([]);
      expect(node.run(10, up)).to.deep.equal(["25 resolved"]);
    });

    it("Does not repeat the alert or lose the end of it if the dappmanager restarts", () => {
      const node = new Node(execution);
      expect(node.run(10, down)).to.have.lengthOf(1);
      node.restartDappmanager();
      expect(node.run(30, down)).to.deep.equal([]);
      node.restartDappmanager();
      expect(node.run(10, up)).to.deep.equal(["45 resolved"]);
    });

    it("Waits the full delay after a boot", () => {
      const node = new Node(execution);
      expect(node.run(4, down)).to.deep.equal([]);
      node.restartDappmanager();
      expect(node.run(4, down)).to.deep.equal([]);
      expect(node.run(10, up)).to.deep.equal([]);
    });

    it("Dismisses the alert without saying the client is back if it is deselected or removed", () => {
      for (const check of [{ ...down(), selected: false }, {}]) {
        const node = new Node(execution);
        node.run(10, down);
        expect(node.run(10, () => check)).to.deep.equal(["10 dismissed"]);
      }
    });

    it("Sends nothing about a selected client that is not installed", () => {
      expect(new Node(execution).run(60, () => ({}))).to.deep.equal([]);
    });

    it("Decides about each client on its own", () => {
      const now = 10 * 60 * 1000;
      const { alerts } = getClientAlerts({
        now,
        selected: [execution, consensus, signer],
        containersByDnp: {
          [execution.dnpName]: [container("geth", "exited")],
          [consensus.dnpName]: [container("beacon-chain", "running")],
          [signer.dnpName]: [container("web3signer", "exited")]
        },
        paused: [signer.dnpName],
        alerted: [consensus.dnpName],
        history: Object.fromEntries(
          [execution, consensus, signer].map(({ dnpName }) => [
            dnpName,
            { notRunningSince: 0, runningSince: 0, restartedAt: [], restartCounts: {} }
          ])
        )
      });
      expect(alerts).to.deep.equal([
        { type: "triggered", client: execution, reason: "stopped", services: ["geth"] },
        { type: "resolved", client: consensus }
      ]);
    });
  });

  describe("getSelectedClients", () => {
    it("Includes the clients of every network", async () => {
      const component = (dnpName: string): unknown => ({
        DbHandlers: Object.fromEntries(
          Object.values(Network).map((network) => [network, { get: () => `${dnpName}-${network}` }])
        ),
        getSignerDnpName: (network: Network) => `${dnpName}-${network}`
      });
      const clients = getSelectedClients(
        component("execution") as Execution,
        component("consensus") as Consensus,
        component("signer") as Signer
      );
      for (const network of Object.values(Network))
        for (const role of ["execution", "consensus", "signer"])
          expect(clients).to.deep.include({ network, role, dnpName: `${role}-${network}` });
    });

    it("Names every network", () => {
      for (const network of Object.values(Network)) {
        const client: SelectedClient = { network, role: "consensus", dnpName: consensus.dnpName };
        const { body } = formatClientAlert({ type: "resolved", client });
        expect(body).to.not.include(`staking on ${network}`);
      }
    });
  });

  describe("formatClientAlert", () => {
    it("Says what is selected and not running, without a cause", () => {
      const alert = formatClientAlert({
        type: "triggered",
        client: consensus,
        reason: "stopped",
        services: ["validator"]
      });
      expect(alert.title).to.equal("Teku Hoodi is not running");
      expect(alert.body).to.equal(
        "Teku Hoodi is selected for staking on Hoodi and is not running. Affected services: validator."
      );
      expect(alert.status).to.equal(Status.triggered);
      expect(alert.category).to.equal(Category.hoodi);
      expect(alert.callToAction?.url).to.equal("http://my.dappnode/packages/my/teku-hoodi.dnp.dappnode.eth/info");
    });

    it("Says when the signer is back", () => {
      const alert = formatClientAlert({ type: "resolved", client: signer });
      expect(alert.body).to.equal("Web3signer Hoodi is the signer of your Hoodi validators and is running again.");
      expect(alert.status).to.equal(Status.resolved);
    });
  });

  describe("isStakerConfigChanging", () => {
    it("Is true for that network until the change ends", () => {
      const onChangeEnd = flagStakerConfigChange(Network.Hoodi);
      expect(isStakerConfigChanging(Network.Hoodi)).to.equal(true);
      expect(isStakerConfigChanging(Network.Mainnet)).to.equal(false);
      onChangeEnd();
      expect(isStakerConfigChanging(Network.Hoodi)).to.equal(false);
    });

    it("Lasts as long as a slow download, but a long change is no longer recent", () => {
      const clock = sinon.useFakeTimers({ toFake: ["Date"] });
      const onChangeEnd = flagStakerConfigChange(Network.Hoodi);
      try {
        expect(isStakerConfigChangeRecent(Network.Hoodi)).to.equal(true);
        clock.tick(60 * 60 * 1000);
        expect(isStakerConfigChanging(Network.Hoodi)).to.equal(true);
        expect(isStakerConfigChangeRecent(Network.Hoodi)).to.equal(false);
      } finally {
        onChangeEnd();
        clock.restore();
      }
    });
  });
});
