import { dbMain } from "./dbFactory.js";

const ETH_USER_RPC_URLS = "eth-user-rpc-urls";

/**
 * Ethereum mainnet JSON-RPC nodes added by the user, in priority order.
 * The URLs can carry API keys: never log them or return them through the API.
 */
export const ethUserRpcUrls = dbMain.staticKey<string[]>(ETH_USER_RPC_URLS, []);
