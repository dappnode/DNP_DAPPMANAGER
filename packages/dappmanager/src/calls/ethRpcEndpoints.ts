import * as db from "@dappnode/db";
import { eventBus } from "@dappnode/eventbus";
import { assertMainnetRpc } from "@dappnode/toolkit";
import { EthRpcEndpoints } from "@dappnode/types";
import { ethProvider, reloadEthRpcEndpoints } from "../index.js";
import {
  MAX_USER_ETH_RPC_ENDPOINTS,
  getEthRpcEndpointHost,
  getEthRpcEndpointId,
  getUserEthRpcEndpointLabel,
  parseUserEthRpcUrl
} from "../utils/ethRpcEndpoints.js";

/**
 * Returns the state of the local full node and of the nodes added by the user.
 * Dappnode's own fallback node is never part of the answer.
 */
export async function ethRpcEndpointsGet(): Promise<EthRpcEndpoints> {
  const health = await ethProvider.checkEndpoints();
  const localNode = health.find((endpoint) => endpoint.type === "local");

  return {
    localNode: { ok: localNode?.ok ?? false, error: localNode?.error },
    userEndpoints: db.ethUserRpcUrls.get().map((url) => {
      const endpoint = health.find((endpoint) => endpoint.type === "user" && endpoint.url === url);
      return {
        id: getEthRpcEndpointId(url),
        host: getEthRpcEndpointHost(url),
        ok: endpoint?.ok ?? false,
        error: endpoint?.error
      };
    }),
    maxUserEndpoints: MAX_USER_ETH_RPC_ENDPOINTS
  };
}

/**
 * Adds an Ethereum mainnet node after checking it is reachable, on mainnet
 * and synced. It is tried after the local node and the nodes already added.
 */
export async function ethRpcEndpointAdd({ secretUrl }: { secretUrl: string }): Promise<void> {
  const url = parseUserEthRpcUrl(secretUrl);
  const urls = db.ethUserRpcUrls.get();

  if (urls.includes(url)) throw Error("This node is already in the list");
  if (urls.length >= MAX_USER_ETH_RPC_ENDPOINTS)
    throw Error(`You can add up to ${MAX_USER_ETH_RPC_ENDPOINTS} nodes. Remove one first`);

  await assertMainnetRpc(url, getUserEthRpcEndpointLabel(url));

  setUserUrls([...urls, url]);
}

export async function ethRpcEndpointRemove({ id }: { id: string }): Promise<void> {
  const urls = db.ethUserRpcUrls.get();
  const remaining = urls.filter((url) => getEthRpcEndpointId(url) !== id);
  if (remaining.length === urls.length) throw Error("This node is not in the list");

  setUserUrls(remaining);
}

function setUserUrls(urls: string[]): void {
  db.ethUserRpcUrls.set(urls);
  reloadEthRpcEndpoints();
  // Trigger an immediate health check
  eventBus.ethRepositoryChanged.emit();
}
