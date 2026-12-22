import * as logUserAction from "./logUserAction.js";
import { logs } from "./logs.js";
import { hiddenValue } from "./logSafeObjects.js";
import { routesData, Routes } from "@dappnode/types";
import { LoggerMiddleware, Args, Result } from "@dappnode/types";

/**
 * Hide secret args that logSafeObjects cannot tell by their name:
 * - Positional strings. Only premium routes take them: the license or its hash
 * - `key` of the premium routes: the license hash, which opens the backup node.
 *   Other routes have a `key` that is not secret, e.g. trusted release keys
 */
function hideSecretArgs(route: string, args: Args): Args {
  return args.map((arg) => {
    if (typeof arg === "string") return hiddenValue;
    if (route.startsWith("premium") && arg?.key) return { ...arg, key: hiddenValue };
    return arg;
  });
}

export const routesLogger: LoggerMiddleware = {
  onCall: (route: string, args: Args = []): void => {
    logs.debug(`RPC call ${route} data`, hideSecretArgs(route, args));
  },

  onSuccess: (route: string, result: Result, args: Args = []): void => {
    if (routesData[route as keyof Routes]?.log) {
      logUserAction.info({
        event: route,
        message: `${route} success`,
        result,
        args: hideSecretArgs(route, args)
      });
      logs.info("RPC success", route);
    } else {
      logs.debug("RPC success", route);
    }
  },

  onError: (route: string, error: Error, args: Args = []): void => {
    const msg = error.message;
    if (isSyncingError(msg)) {
      logs.warn(`Chain is still syncing, on ${route}: ${msg}`);
    } else {
      if (isNodeConnectionError(msg)) logs.warn(`Error connecting to ethchain node, on ${route}: ${msg}`);
      else logs.error("RPC error", route, error);
      logUserAction.error({
        event: route,
        message: error.message,
        stack: error.stack,
        args: hideSecretArgs(route, args)
      });
    }
  }
};

export const subscriptionsLogger: LoggerMiddleware = {
  onCall: (route: string, args: Args = []): void => {
    logs.debug(`Subscription ${route}`, args);
  },

  onError: (route: string, error: Error, args: Args = []): void => {
    logs.error("Subscription error", route, error);
    logs.debug("Subscription error", route, args);
  }
};

/**
 * When attempting a JSON RPC but the connection with the node is closed
 */
function isNodeConnectionError(msg: string): boolean {
  return msg.includes("connection not open");
}

/**
 * When attempting to call a contract while the chain is syncing
 */
function isSyncingError(msg: string): boolean {
  return msg.includes("decode 0x from ABI") || msg.includes("decode address from ABI");
}
