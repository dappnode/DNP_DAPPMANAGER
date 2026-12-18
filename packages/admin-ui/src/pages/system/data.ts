// This will be used later in our root reducer and selectors
export const pathName = "system";
export const relativePath = pathName + "/info"; // default redirect to info
export const rootPath = pathName + "/*";
export const title = "System";

// Aditional data

// Sub-paths
export const subPaths = {
  info: "info",
  identity: "identity",
  security: "security",
  autoUpdates: "auto-updates",
  repository: "/repository",
  staticIp: "static-ip",
  network: "network",
  update: "update",
  ipfs: "ipfs",
  ethereum: "ethereum",
  peers: "add-ipfs-peer", // Mantain it for backwards compatibility with the previous IFPS peer links
  profile: "profile",
  advanced: "advanced",
  host: "host",
  app: "app",
  backup: "backup"
};

// Computed paths
export const systemProfilePath = `${pathName}/${subPaths.profile}`;

// DAppNode data
export const ipfsApiUrl = "http://ipfs.dappnode:5001/api/v0";
export const ipfsGatewayUrl = "http://ipfs.dappnode:8080";
