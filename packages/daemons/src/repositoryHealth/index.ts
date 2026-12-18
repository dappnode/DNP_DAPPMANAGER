import { logs } from "@dappnode/logger";
import { runAtMostEvery } from "@dappnode/utils";
import { notifications } from "@dappnode/notifications";
import { Category, Priority, Status } from "@dappnode/types";
import * as db from "@dappnode/db";
import { getIpfsUrls } from "@dappnode/installer";
import { params } from "@dappnode/params";
import { eventBus } from "@dappnode/eventbus";

const CHECK_INTERVAL = 10 * 60 * 1000; // 10 minutes

let ipfsFailureCount = 0;
let ipfsNotificationSent = false;
let ethFailureCount = 0;
let ethNotificationSent = false;

async function checkIpfsHealth(): Promise<void> {
  const ipfsClientTarget = db.ipfsClientTarget.get();
  const ipfsUrls = getIpfsUrls();

  const correlationId = "core-ipfs-check";

  try {
    // check health by fetching CID of empty directory QmUNLLsPACCz1vLxQVkXqqLX5R1X345qqfHbsf67hvA3Nn. Most of ipfs nodes should have it.
    // checked against: https://ipfs.io https://gateway-dev.ipfs.dappnode.io https://ipfs-gateway.dappnode.net
    let healthyUrl: string | undefined;
    const errors: string[] = [];
    for (const ipfsUrl of ipfsUrls) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10_000);
      try {
        const res = await fetch(`${ipfsUrl}/ipfs/QmUNLLsPACCz1vLxQVkXqqLX5R1X345qqfHbsf67hvA3Nn`, {
          method: "GET",
          headers: { "Content-Type": "application/json" },
          signal: controller.signal
        });
        if (!res.ok) throw new Error(`Status ${res.status}`);
        healthyUrl = ipfsUrl;
        break;
      } catch (error) {
        errors.push(`${ipfsUrl}: ${error}`);
      } finally {
        clearTimeout(timeout);
      }
    }
    if (!healthyUrl) throw new Error(errors.join("; "));

    logs.info(`IPFS endpoint (${ipfsClientTarget}) at ${healthyUrl} is healthy`);

    // reset failure count on success
    ipfsFailureCount = 0;
    if (ipfsNotificationSent) {
      await notifications.sendNotification({
        title: "Your Dappnode IPFS endpoint is resolving content correctly",
        dnpName: params.dappmanagerDnpName,
        body: `Access to decentralized content has been restored and is functioning as expected.`,
        category: Category.system,
        priority: Priority.high,
        status: Status.resolved,
        isBanner: true,
        isRemote: false,
        correlationId
      });
      ipfsNotificationSent = false;
    }
  } catch (error) {
    logs.error(`IPFS endpoints (${ipfsClientTarget}) at ${ipfsUrls.join(", ")} are unhealthy: ${error}`);

    // increment failure count and send notification after threshold
    ipfsFailureCount += 1;
    if (ipfsFailureCount >= 3 && !ipfsNotificationSent) {
      await notifications.sendNotification({
        title: "Your Dappnode IPFS endpoint is not resolving content correctly.",
        dnpName: params.dappmanagerDnpName,
        body: `Dappnode IPFS endpoints (${ipfsClientTarget}) at ${ipfsUrls.join(", ")} are currently unreachable or not resolving content correctly. This may affect access to decentralized content or applications relying on IPFS.`,
        category: Category.system,
        priority: Priority.high,
        status: Status.triggered,
        callToAction: {
          title: `Switch to ${ipfsClientTarget && ipfsClientTarget === "local" ? "Remote" : "Local"} IPFS`,
          url: "http://my.dappnode/system/ipfs"
        },
        isBanner: true,
        isRemote: false,
        correlationId
      });
      ipfsNotificationSent = true;
    }
  }
}

/**
 * Reports the state of every Ethereum endpoint used to resolve packages,
 * naming them by label. Injected so this package does not depend on the toolkit.
 */
export type CheckEthEndpoints = () => Promise<{ label: string; ok: boolean; error?: string }[]>;

async function checkEthHealth(checkEthEndpoints: CheckEthEndpoints): Promise<void> {
  const correlationId = "core-eth-check";

  try {
    const endpoints = await checkEthEndpoints();
    const healthy = endpoints.filter((endpoint) => endpoint.ok);
    if (healthy.length === 0)
      throw new Error(endpoints.map((endpoint) => `${endpoint.label}: ${endpoint.error}`).join("; "));

    logs.info(`Ethereum endpoints healthy: ${healthy.map((endpoint) => endpoint.label).join(", ")}`);

    // reset failure count on success
    ethFailureCount = 0;
    if (ethNotificationSent) {
      await notifications.sendNotification({
        title: "Ethereum Repository Accessible",
        dnpName: params.dappmanagerDnpName,
        body: `Your DAppNode has successfully reconnected to the Ethereum repository.
Syncing and access to Ethereum chain data should now resume normally.`,
        category: Category.system,
        priority: Priority.high,
        status: Status.resolved,
        isBanner: true,
        isRemote: false,
        correlationId
      });
      ethNotificationSent = false;
    }
  } catch (error) {
    logs.error(`No Ethereum endpoint is healthy: ${error}`);

    // increment failure count and send notification after threshold
    ethFailureCount += 1;
    if (ethFailureCount >= 3 && !ethNotificationSent) {
      await notifications.sendNotification({
        title: "Ethereum Repository Unreachable",
        dnpName: params.dappmanagerDnpName,
        body: `Your Dappnode is currently unable to connect to any Ethereum endpoint. Installing and updating packages may fail until the connection is back.`,
        category: Category.system,
        priority: Priority.high,
        status: Status.triggered,
        callToAction: {
          title: "Check docs",
          url: "https://docs.dappnode.io/docs/user/repository/ethereum"
        },
        isBanner: true,
        isRemote: false,
        correlationId
      });
      ethNotificationSent = true;
    }
  }
}

export function startRepositoryHealthDaemon(checkEthEndpoints: CheckEthEndpoints, signal: AbortSignal): void {
  runAtMostEvery(() => checkIpfsHealth(), CHECK_INTERVAL, signal);
  runAtMostEvery(() => checkEthHealth(checkEthEndpoints), CHECK_INTERVAL, signal);
  // Immediate health checks when repository targets change
  eventBus.ipfsRepositoryChanged.on(() => {
    checkIpfsHealth().catch((error) => logs.error("Error on IPFS health check after repository change", error));
  });
  eventBus.ethRepositoryChanged.on(() => {
    checkEthHealth(checkEthEndpoints).catch((error) =>
      logs.error("Error on Ethereum health check after repository change", error)
    );
  });
}
