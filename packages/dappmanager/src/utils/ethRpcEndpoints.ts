import crypto from "crypto";
import { RpcEndpoint } from "@dappnode/toolkit";

export const MAX_USER_ETH_RPC_ENDPOINTS = 5;

/**
 * Stable identifier of a user endpoint that does not reveal its URL, which
 * can carry an API key.
 */
export function getEthRpcEndpointId(url: string): string {
  return crypto.createHash("sha256").update(url).digest("hex").slice(0, 12);
}

/** The only part of a user endpoint URL shown in the UI, logs and errors */
export function getEthRpcEndpointHost(url: string): string {
  return new URL(url).host;
}

export function getUserEthRpcEndpointLabel(url: string): string {
  return `Custom node (${getEthRpcEndpointHost(url)})`;
}

/**
 * Validates and normalizes a URL typed by the user. Errors never echo the
 * input, since they are logged and shown in the UI.
 */
export function parseUserEthRpcUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw Error("The node URL is not valid. Example: https://my-node.example.com:8545");
  }
  if (url.protocol === "ws:" || url.protocol === "wss:")
    throw Error("WebSocket URLs are not supported. Use the HTTP URL of the node");
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw Error("The node URL must start with http:// or https://");
  return url.href;
}

/**
 * Endpoints used to read the package contracts, in the order they are tried:
 * the local full node, the nodes added by the user, and Dappnode's own node.
 */
export function buildEthRpcEndpoints({
  localUrl,
  localBeaconchainUrl,
  userUrls,
  fallbackUrl,
  fallbackHeaders
}: {
  localUrl: string;
  localBeaconchainUrl: string;
  userUrls: string[];
  fallbackUrl: string;
  fallbackHeaders: Record<string, string>;
}): RpcEndpoint[] {
  return [
    { url: localUrl, beaconchainUrl: localBeaconchainUrl, label: "Local node", type: "local" },
    ...userUrls.map((url): RpcEndpoint => ({ url, label: getUserEthRpcEndpointLabel(url), type: "user" })),
    { url: fallbackUrl, label: "Dappnode fallback", type: "remote", headers: fallbackHeaders }
  ];
}
