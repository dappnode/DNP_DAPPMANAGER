import * as db from "@dappnode/db";
import { eventBus } from "@dappnode/eventbus";
import { initializeDb } from "./initializeDb.js";
import {
  ensureIpv4Forward,
  recreateDappnode,
  copyHostScripts,
  copyHostServices,
  copyHostTimers
} from "@dappnode/hostscriptsservices";
import { DappnodeInstaller, getIpfsUrls, postRestartPatch } from "@dappnode/installer";
import * as calls from "./calls/index.js";
import { routesLogger, subscriptionsLogger, logs } from "@dappnode/logger";
import * as routes from "./api/routes/index.js";
import { params } from "@dappnode/params";
import { getVpnApiClient } from "./api/vpnApiClient.js";
import { getVersionData, isNewDappmanagerVersion } from "./utils/index.js";
import { createGlobalEnvsEnvFile } from "@dappnode/utils";
import { startAvahiDaemon, startDaemons } from "@dappnode/daemons";
import { executeMigrations } from "@dappnode/migrations";
import { startTestApi } from "./api/startTestApi.js";
import { getLimiter, getViewsCounterMiddleware, getEthForwardMiddleware } from "./api/middlewares/index.js";
import { AdminPasswordDb } from "./api/auth/adminPasswordDb.js";
import { DeviceCalls } from "./calls/device/index.js";
import { startHttpApi } from "./api/startHttpApi.js";
import { resumeRestoreIfInterrupted } from "./fullBackup/restore.js";
import { restoreDeps } from "./fullBackup/restoreDeps.js";
import { DappNodeDirectory, DappNodeRegistry, MultiUrlJsonRpcProvider } from "@dappnode/toolkit";
import { Consensus, Execution, MevBoost, Signer } from "@dappnode/stakers";
import { buildEthRpcEndpoints } from "./utils/ethRpcEndpoints.js";

const controller = new AbortController();

process.on("unhandledRejection", (reason) => {
  console.error("Unhandled Rejection:", reason);
});
process.on("uncaughtException", (err) => {
  console.error("Uncaught Exception:", err);
});

// Graceful shutdown. `docker stop` sends SIGTERM, and node as PID 1 ignores it without a handler
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    controller.abort();
    server.close();
    process.exit(0);
  });
}

// Initialize DB must be the first step so the db has the required values
initializeDb()
  .then(() => logs.info("Initialized Database"))
  .catch((e) => logs.error("Error inititializing Database", e));

let ipfsUrls = [params.IPFS_LOCAL];
try {
  ipfsUrls = getIpfsUrls();
} catch (e) {
  logs.error(`Error getting IPFS URLs: ${e.message}. Using default: ${ipfsUrls}`);
}

// Read and print version data
const versionData = getVersionData();
if (versionData.ok) logs.info("Version info", versionData.data);
else logs.error(`Error getting version data: ${versionData.message}`);

function getEthRpcEndpoints() {
  return buildEthRpcEndpoints({
    localUrl: "http://execution.mainnet.dncore.dappnode:8545",
    localBeaconchainUrl: "http://beacon-chain.mainnet.dncore.dappnode:3500",
    userUrls: db.ethUserRpcUrls.get(),
    fallbackUrl: params.ETH_MAINNET_RPC_URL_REMOTE,
    fallbackHeaders: {
      ["x-dappmanager-version"]: `${versionData.data.version}-${db.versionData.get().commit?.slice(0, 8)}`
    }
  });
}

export const ethProvider = new MultiUrlJsonRpcProvider(getEthRpcEndpoints(), {
  log: (level, message) => logs[level](message)
});

/** Applies a change in the nodes added by the user, without a restart */
export function reloadEthRpcEndpoints(): void {
  ethProvider.setEndpoints(getEthRpcEndpoints());
}

// Required db to be initialized
export const directory = new DappNodeDirectory(ethProvider);
export const dappnodeInstaller = new DappnodeInstaller(ipfsUrls, ethProvider);

export const publicRegistry = new DappNodeRegistry("public");

// TODO: find a way to move the below constants to the api itself
const vpnApiClient = getVpnApiClient(params);
const adminPasswordDb = new AdminPasswordDb(params);
const deviceCalls = new DeviceCalls({
  eventBus,
  adminPasswordDb,
  vpnApiClient
});

// Start HTTP API
const server = startHttpApi({
  params,
  logs,
  routes,
  limiterMiddleware: getLimiter(),
  counterViewsMiddleware: getViewsCounterMiddleware(),
  ethForwardMiddleware: getEthForwardMiddleware(),
  routesLogger,
  methods: { ...calls, ...deviceCalls },
  subscriptionsLogger,
  adminPasswordDb,
  eventBus,
  isNewDappmanagerVersion,
  getIpfsFileBytes: (cid, maxBytes) => dappnodeInstaller.getIpfsFileBytes(cid, maxBytes)
});

// Start Test API
if (params.TEST) startTestApi();

// Create staker instances
export const execution = new Execution(dappnodeInstaller);
export const consensus = new Consensus(dappnodeInstaller);
export const mevBoost = new MevBoost(dappnodeInstaller);
export const signer = new Signer(dappnodeInstaller);

// Execute migrations
executeMigrations().catch((e) => logs.error("Error on executeMigrations", e));
// Start daemons
startDaemons(
  dappnodeInstaller,
  execution,
  consensus,
  signer,
  mevBoost,
  () => ethProvider.checkEndpoints(),
  controller.signal
);

if (!params.DISABLE_HOST_SCRIPTS) {
  Promise.all([
    // Copy host scripts
    copyHostScripts().catch((e) => logs.error("Error copying host scripts", e)),
    // Copy host services
    copyHostServices().catch((e) => logs.error("Error copying host services", e)),
    // Copy host timers
    copyHostTimers().catch((e) => logs.error("Error copying host timers", e))
  ]).then(() => {
    // ensure ipv4 forward
    ensureIpv4Forward().catch((e) => logs.error("Error ensuring ipv4 forward", e));
    // avahiDaemon uses a host script that must be copied before been initialized
    startAvahiDaemon().catch((e) => logs.error("Error starting avahi daemon", e));
    // start recreate-dappnode service with timer
    recreateDappnode().catch((e) => logs.error("Error starting service recreate dappnode", e));
  });
} else {
  logs.info("Host scripts/services disabled (DISABLE_HOST_SCRIPTS=true)");
}

// Create the global env file
createGlobalEnvsEnvFile();

// TODO: find a proper place for this
// Store pushed notifications in DB
eventBus.notification.on((notification) => {
  db.notificationPush(notification.id, notification);
});

// Initial calls to check this DAppNode's status
// TODO: find a proper place for this. Consider having a initial calls health check
if (!params.DISABLE_HOST_SCRIPTS) {
  calls
    .passwordIsSecure()
    .then((isSecure) => logs.info("Host password is", isSecure ? "secure" : "INSECURE"))
    .catch((e) => logs.error("Error checking if host user password is secure", e));
}

postRestartPatch().catch((e) => logs.error("Error on postRestartPatch", e));

// Continue a full backup restore interrupted by a dappmanager restart
try {
  resumeRestoreIfInterrupted(restoreDeps);
} catch (e) {
  logs.error("Error resuming full backup restore", e);
}
