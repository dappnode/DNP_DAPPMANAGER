import { BeaconBackupNetworkStatus, IpfsClientTarget, PortProtocol, Routes } from "@dappnode/types";
import { autoUpdate } from "./autoUpdate";
import { devices } from "./devices";
import { fetchPkgsData } from "./fetchPkgsData";
import { mockFullBackupStatus } from "./fullBackup";
import { httpsPortal } from "./httpsPortal";
import { localProxying } from "./localProxying";
import { notifications } from "./notifications";
import { packages } from "./packages";
import { password } from "./password";
import { ssh } from "./ssh";
import { telegram } from "./telegram";
import { userActionLogs } from "./userActionLogs";
import { volumes } from "./volumes";
import { wireguard } from "./wireguard";
import { wifi } from "./wifi";
import { releaseTrustedKey } from "./releaseTrustedKey";
import { stakerConfig } from "./stakerConfig";

const namedSpacedCalls = {
  ...autoUpdate,
  ...devices,
  ...fetchPkgsData,
  ...httpsPortal,
  ...localProxying,
  ...notifications,
  ...packages,
  ...password,
  ...releaseTrustedKey,
  ...ssh,
  ...stakerConfig,
  ...telegram,
  ...userActionLogs,
  ...volumes,
  ...wireguard,
  ...wifi
};

const dappnodeWebName = "Mock-DAppNode";

export const otherCalls: Omit<Routes, keyof typeof namedSpacedCalls> = {
  backupGet: async () => ({
    fileId: "64020f6e8d2d02aa2324dab9cd68a8ccb186e192232814f79f35d4c2fbf2d1cc",
    failedItems: []
  }),
  backupRestore: async () => ({ failedItems: [] }),
  fullBackupRestoreStatus: async () => ({ status: "idle", steps: [], warnings: [], stoppedValidators: [] }),
  fullBackupPendingGet: async () => [
    {
      fileName: "dappnode-backup-2026-11-22T18-40-00Z-9f3c.dnbackup",
      sizeBytes: 1843200,
      createdAt: "2026-11-22T18:40:00.000Z",
      slashingProtectionExported: [{ dnpName: "web3signer.dnp.dappnode.eth", validatorCount: 4 }]
    }
  ],
  fullBackupPendingDiscard: async () => {},
  fullBackupUploadDiscard: async () => {},
  fullBackupInfo: async () => ({
    passwordMinLength: 10,
    packages: [
      {
        dnpName: "dappmanager.dnp.dappnode.eth",
        version: "0.2.95",
        isCore: true,
        coverage: "covered",
        validator: false,
        exportsSlashingProtection: false,
        backupItems: [],
        namedVolumes: ["dappmanagerdnpdappnodeeth_data"]
      },
      {
        dnpName: "bind.dnp.dappnode.eth",
        version: "0.2.12",
        isCore: true,
        coverage: "stateless",
        validator: false,
        exportsSlashingProtection: false,
        backupItems: [],
        namedVolumes: []
      },
      {
        dnpName: "geth.dnp.dappnode.eth",
        version: "1.14.0",
        isCore: false,
        coverage: "not-covered",
        validator: false,
        exportsSlashingProtection: false,
        backupItems: [],
        namedVolumes: ["gethdnpdappnodeeth_data"]
      },
      {
        dnpName: "rotki.dnp.dappnode.eth",
        version: "1.3.0",
        isCore: false,
        coverage: "covered",
        validator: false,
        exportsSlashingProtection: false,
        backupItems: ["data", "logs"],
        namedVolumes: ["rotkidnpdappnodeeth_data"]
      },
      {
        dnpName: "web3signer.dnp.dappnode.eth",
        version: "2.1.0",
        isCore: false,
        coverage: "covered",
        validator: true,
        exportsSlashingProtection: true,
        backupItems: ["keystores", "brain-db"],
        namedVolumes: ["web3signerdnpdappnodeeth_data"]
      }
    ]
  }),
  fullBackupStatus: async () => mockFullBackupStatus(),
  nodeStatusGetByNetwork: async () => ({
    mainnet: {
      ec: {
        name: "Geth",
        state: "synced",
        isSynced: true,
        currentBlock: 23648945,
        progress: 100,
        peers: 50,
        background: "Indexing transactions",
        details: [
          { label: "Latest block", value: "23,648,945, 8 s old" },
          { label: "Reports syncing", value: "Yes" },
          { label: "Sync position", value: "23,648,945 of 23,648,945" },
          { label: "Package status report", value: "Yes" }
        ]
      },
      cc: {
        name: "Nimbus",
        state: "synced",
        isSynced: true,
        currentBlock: 12875373,
        progress: 100,
        peers: 40,
        details: [
          { label: "Head slot", value: "12,875,373" },
          { label: "Current slot", value: "12,875,374" },
          { label: "Slots behind", value: "1" },
          { label: "Reports syncing", value: "No" },
          { label: "Optimistic", value: "No" },
          { label: "Execution client online", value: "Yes" }
        ]
      }
    },
    gnosis: {
      ec: {
        name: "Nethermind",
        state: "syncing",
        isSynced: false,
        currentBlock: 0,
        progress: 43,
        peers: 25,
        phase: "Downloading state",
        phaseProgress: 43,
        etaSeconds: 9000,
        details: [
          { label: "Latest block", value: "Genesis" },
          { label: "Reports syncing", value: "Yes" },
          { label: "Sync position", value: "0 of 42,515,307" },
          { label: "Package status report", value: "Yes" }
        ]
      },
      cc: {
        name: "Teku",
        state: "waiting",
        isSynced: false,
        currentBlock: 18375221,
        progress: 0,
        peers: 60,
        phase: "Waiting for the execution client to sync",
        phaseProgress: null
      }
    },
    hoodi: {
      ec: {
        name: "besu",
        state: "syncing",
        isSynced: false,
        currentBlock: 1480848,
        progress: 0,
        peers: 30,
        phase: "Healing state",
        phaseProgress: null,
        behind: { unit: "blocks", seconds: 273600, count: 22800, approximate: true },
        details: [
          { label: "Latest block", value: "1,480,848, 3 d 4 h old" },
          { label: "Reports syncing", value: "No" },
          { label: "Package status report", value: "Yes" }
        ]
      },
      cc: {
        name: "Prysm",
        state: "syncing",
        isSynced: false,
        currentBlock: 1592925,
        progress: 62,
        peers: 20,
        phase: "Syncing the beacon chain",
        phaseProgress: 62,
        behind: { count: 3200, unit: "slots", seconds: 38400 },
        etaSeconds: 1500,
        details: [
          { label: "Head slot", value: "1,592,925" },
          { label: "Current slot", value: "1,596,125" },
          { label: "Slots behind", value: "3,200" },
          { label: "Reports syncing", value: "Yes" },
          { label: "Optimistic", value: "No" }
        ]
      }
    },
    sepolia: {
      ec: { error: "Connection refused", reason: "starting", phase: "Downloading snapshot", phaseProgress: 37 },
      cc: {
        name: "Lighthouse",
        state: "stalled",
        isSynced: false,
        currentBlock: 9100000,
        progress: 0,
        peers: 0,
        phase: "No peers",
        phaseProgress: null,
        issues: ["No peers"]
      }
    }
  }),
  packageNodesStatusGet: async () => [
    {
      dnpName: "bitcoin.dnp.dappnode.eth",
      serviceName: "bitcoin.dnp.dappnode.eth",
      network: "bitcoin",
      role: "node",
      unit: "blocks",
      result: {
        name: "bitcoin",
        state: "synced",
        isSynced: true,
        currentBlock: 926431,
        progress: 100,
        peers: 11,
        background: "Building txindex",
        details: [
          { label: "Latest block", value: "926,431, 7 min old" },
          { label: "Node reports", value: "Synced" },
          { label: "Pruned", value: "No" }
        ]
      }
    },
    {
      dnpName: "near.dnp.dappnode.eth",
      serviceName: "near",
      network: "near",
      role: "node",
      unit: "blocks",
      result: {
        name: "near",
        state: "syncing",
        isSynced: false,
        currentBlock: 171200450,
        progress: 62,
        peers: 34,
        phase: "Downloading blocks",
        phaseProgress: 62,
        behind: { count: 48210, unit: "blocks" },
        etaSeconds: 2700,
        details: [
          { label: "Latest block", value: "171,200,450, 14 h 2 min old" },
          { label: "Sync target", value: "171,248,660" },
          { label: "Node reports", value: "Syncing" },
          { label: "Validator account", value: "a_validator_with_a_long_account_name.poolv1.near" }
        ]
      }
    },
    {
      dnpName: "juno.dnp.dappnode.eth",
      serviceName: "juno",
      network: "starknet",
      role: "node",
      unit: "blocks",
      result: {
        name: "juno",
        state: "waiting",
        isSynced: false,
        currentBlock: 0,
        progress: 0,
        peers: null,
        phase: "Waiting for the Ethereum execution client",
        phaseProgress: null,
        issues: ["Ethereum execution client is not synced"],
        details: [
          { label: "Node reports", value: "Syncing" },
          { label: "Ethereum execution client", value: "Not synced" }
        ]
      }
    },
    {
      dnpName: "pathfinder.dnp.dappnode.eth",
      serviceName: "pathfinder",
      network: "starknet",
      role: "node",
      unit: "blocks",
      result: {
        error: "The node's API is not answering yet",
        reason: "starting",
        phase: "Downloading snapshot",
        phaseProgress: 37
      }
    },
    {
      dnpName: "my-chain.public.dappnode.eth",
      serviceName: "node",
      network: null,
      role: "node",
      unit: "blocks",
      result: { error: "No recent status report from the package", reason: "unknown" }
    }
  ],
  changeIpfsTimeout: async () => {},
  cleanCache: async () => {},
  cleanDb: async () => {},
  copyFileToDockerContainer: async () => {},
  diagnose: async () => [],
  getHostUptime: async () => "1 week, 1 day, 5 hours, 10 minutes",
  hostOsEndOfLifeGet: async () => null,
  osUpgradeInfoGet: async () => ({
    currentRelease: "Debian 11 (bullseye)",
    targetRelease: "Debian 12 (bookworm)",
    isResume: false,
    requirements: [
      {
        title: "Full backup downloaded",
        ok: false,
        message: "Create and download a full backup first. It is your way back if the upgrade fails"
      },
      { title: "Free disk space", ok: true, message: "48.4 GB free" },
      { title: "Package manager healthy", ok: true, message: "No broken or held packages" },
      {
        title: "Docker installed through apt",
        ok: true,
        message: "Docker will be upgraded together with the system"
      },
      { title: "New release reachable", ok: true, message: "The repositories of Debian 12 (bookworm) answer" }
    ],
    warnings: [],
    canStart: false,
    status: { state: "none" }
  }),
  osUpgradeStart: async () => {},
  ipfsTest: async () => {},
  ipPublicGet: async () => ({
    publicIp: "85.84.83.82"
  }),

  packageSentDataDelete: async () => {},

  portsToOpenGet: async () => [
    {
      portNumber: 8092,
      protocol: PortProtocol.TCP,
      serviceName: "vpn.dnp.dappnode.eth",
      dnpName: "DAppNodeCore-vpn.dnp.dappnode.eth"
    },
    {
      portNumber: 1194,
      protocol: PortProtocol.UDP,
      serviceName: "vpn.dnp.dappnode.eth",
      dnpName: "DAppNodeCore-vpn.dnp.dappnode.eth"
    }
  ],
  portsUpnpStatusGet: async () => [
    {
      port: 8092,
      protocol: PortProtocol.UDP,
      status: "open",
      serviceName: "validator",
      dnpName: "dnp.prysm.eth"
    },
    {
      port: 1194,
      protocol: PortProtocol.TCP,
      status: "open",
      serviceName: "validator",
      dnpName: "dnp.prysm.eth"
    }
  ],
  portsApiStatusGet: async () => [
    {
      port: 8092,
      protocol: PortProtocol.UDP,
      status: "open",
      serviceName: "validator",
      dnpName: "dnp.prysm.eth"
    },
    {
      port: 1194,
      protocol: PortProtocol.TCP,
      status: "open",
      serviceName: "validator",
      dnpName: "dnp.prysm.eth"
    }
  ],
  dappnodeWebNameSet: async () => {},
  statsCpuGet: async () => ({
    usedPercentage: 88,
    numberOfCores: 4,
    temperatureAverage: 40
  }),
  statsMemoryGet: async () => ({
    total: 8093155328,
    used: 6535839744,
    free: 179961856,
    usedPercentage: 34
  }),
  statsDiskGet: async () => ({
    total: 241440808960,
    used: 189458415616,
    free: 39646527488,
    usedPercentage: 83
  }),
  mountpointsGet: async () => [
    {
      mountpoint: "",
      use: "87%",
      used: 43e9,
      total: 0,
      free: 121e9,
      vendor: "Host",
      model: "(default)"
    },
    {
      mountpoint: "/data",
      use: "68%",
      used: 380e9,
      total: 500e9,
      free: 141e9,
      vendor: "ATA",
      model: "CT500MX500SSD4"
    },
    {
      mountpoint: "/media/usb0",
      use: "89%",
      used: 198642520,
      total: 235782040,
      free: 25092776,
      vendor: "SanDisk",
      model: "Ultra_USB_3.0"
    },
    {
      mountpoint: "/media/usb1",
      use: "100%",
      used: 4e9,
      total: 16e9,
      free: 7.1e9,
      vendor: "SanDisk",
      model: "Ultra_USB_3.0"
    }
  ],

  newFeatureStatusSet: async () => {},
  poweroffHost: async () => {},
  rebootHost: async () => {},
  setStaticIp: async () => {},

  systemInfoGet: async () => ({
    versionData: {
      branch: "test",
      commit: "a5a5a5a5",
      version: "0.2.0"
    },
    versionDataVpn: {
      branch: "test",
      commit: "a8a8a8a8",
      version: "0.2.1"
    },
    ip: "85.84.83.82",
    name: "My-DAppNode",
    staticIp: "", // "85.84.83.82",
    dappnodeWebName,
    domain: "1234acbd.dyndns.io",
    upnpAvailable: true,
    noNatLoopback: false,
    alertToOpenPorts: false,
    internalIp: "192.168.0.1",
    publicIp: "85.84.83.82",
    identityAddress: "0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B",
    ethRemoteRpc: "http://remoteNode.dappnode:8545",
    fullnodeDomainTarget: "geth.dnp.dappnode.eth",
    newFeatureIds: [
      //"repository",
      //"repository-fallback",
      //"system-auto-updates",
      //"enable-ethical-metrics",
      //"change-host-password"
    ]
  }),
  natRenewalEnable: async () => {},
  natRenewalIsEnabled: async () => true,
  lvmhardDisksGet: async () => [
    { name: "sda", size: "3.7T" },
    { name: "nvme0n1", size: "3.7T" }
  ],
  lvmVolumeGroupsGet: async () => [{ vg_name: "rootvg", vg_size: "<7.28t" }],
  lvmLogicalVolumesGet: async () => [
    { lv_name: "root", vg_name: "rootvg", lv_size: "<7.28t" },
    { lv_name: "swap_1", vg_name: "rootvg", lv_size: "976.00m" }
  ],
  lvmDiskSpaceExtend: async () => "Successfully extended LVM disk space",
  ipfsClientTargetSet: async () => {},
  ipfsClientTargetGet: async () => ({
    ipfsClientTarget: IpfsClientTarget.remote,
    ipfsGateway: ["https://ipfs-gateway.dappnode.net"]
  }),
  mirrorProviderGet: async () => ({ enabled: false }),
  mirrorProviderSet: async () => {},
  enableEthicalMetrics: async () => {},
  getEthicalMetricsConfig: async () => ({
    mail: "@example.com",
    enabled: true,
    tgChannelId: null
  }),
  disableEthicalMetrics: async () => {},
  optimismConfigGet: async () => ({
    executionClients: [
      {
        status: "ok",
        dnpName: "op-geth.dnp.dappnode.eth",
        avatarUrl: "",
        isInstalled: true,
        isUpdated: true,
        isRunning: true,
        data: {
          dnpName: "package",
          reqVersion: "0.1.0",
          semVersion: "0.1.0",
          imageFile: {
            hash: "QM..",
            source: "ipfs",
            size: 123
          },
          warnings: {},
          signedSafe: true,
          manifest: {
            name: "geth.dnp.dappnode.eth",
            description: "Go implementation of ethereum. Execution client",
            shortDescription: "Go implementation of ethereum",
            version: "0.1.0"
          }
        },
        isSelected: true,
        enableHistorical: true
      },
      {
        status: "ok",
        dnpName: "op-erigon.dnp.dappnode.eth",
        avatarUrl: "",
        isInstalled: true,
        isUpdated: true,
        isRunning: true,
        data: {
          dnpName: "package",
          reqVersion: "0.1.0",
          semVersion: "0.1.0",
          imageFile: {
            hash: "QM..",
            source: "ipfs",
            size: 123
          },
          warnings: {},
          signedSafe: true,
          manifest: {
            name: "geth.dnp.dappnode.eth",
            description: "Go implementation of ethereum. Execution client",
            shortDescription: "Go implementation of ethereum",
            version: "0.1.0"
          }
        },
        isSelected: false,
        enableHistorical: false
      }
    ],
    rollup: {
      status: "ok",
      dnpName: "op-node.dnp.dappnode.eth",
      avatarUrl: "",
      isInstalled: false,
      isUpdated: false,
      isRunning: true,
      data: {
        dnpName: "package",
        reqVersion: "0.1.0",
        semVersion: "0.1.0",
        imageFile: {
          hash: "QM..",
          source: "ipfs",
          size: 123
        },
        warnings: {},
        signedSafe: true,
        manifest: {
          name: "geth.dnp.dappnode.eth",
          description: "Go implementation of ethereum. Execution client",
          shortDescription: "Go implementation of ethereum",
          version: "0.1.0"
        }
      },
      isSelected: false,
      mainnetRpcUrl: ""
    },
    archive: {
      status: "ok",
      dnpName: "op-l2geth.dnp.dappnode.eth",
      avatarUrl: "",
      isInstalled: false,
      isUpdated: false,
      isRunning: true,
      data: {
        dnpName: "package",
        reqVersion: "0.1.0",
        semVersion: "0.1.0",
        imageFile: {
          hash: "QM..",
          source: "ipfs",
          size: 123
        },
        warnings: {},
        signedSafe: true,
        manifest: {
          name: "geth.dnp.dappnode.eth",
          description: "Go implementation of ethereum. Execution client",
          shortDescription: "Go implementation of ethereum",
          version: "0.1.0"
        }
      },
      isSelected: true
    }
  }),
  optimismConfigSet: async () => {},
  updateUpgrade: async () => "Successfully updated",
  setShouldShownSmooth: async () => {},
  getShouldShowSmooth: async () => true,
  dockerUpgrade: async () => {},
  dockerUpgradeCheck: async () => ({
    isDockerInUnattendedUpgrades: true,
    isDockerInstalledThroughApt: true,
    dockerHostVersion: "20.10.7",
    dockerLatestVersion: "20.10.8"
  }),
  getCoreVersion: async () => "0.2.92",
  notificationsSendCustom: async () => {},
  notificationsGetAllEndpoints: async () => {
    return { "geth.dnp.dappnode.eth": { endpoints: [], customEndpoints: [], isCore: false } };
  },
  notificationsGetUnseenCount: async () => 2,
  notificationsSetAllSeen: async () => {},
  notificationSetSeenByCorrelationID: async () => {},
  notificationsUpdateEndpoints: async () => {},
  notificationsGetAll: async () => [],
  notificationsGetBanner: async () => [],
  notificationsApplyPreviousEndpoints: async () => {
    return { endpoints: [], customEndpoints: [] };
  },
  notificationsPackageStatus: async () => ({
    notificationsDnp: null,
    isInstalled: false,
    isRunning: false,
    isNotifierRunning: false,
    servicesNotRunning: []
  }),
  notificationsGetVapidKey: async () => "B3N1b2JzY3JpcHRpb25LZXk6IHNvbWUtdmFwaWQta2V5",
  notificationsGetSubscriptions: async () => [],
  notificationsPostSubscription: async () => {},
  notificationsUpdateSubAlias: async () => {},
  notificationsDeleteSubscription: async () => {},
  notificationsSendSubTest: async () => {},
  pwaUrlGet: async () => "https://pwa.abcdef.dyndns.dappnode.io",
  pwaRequirementsGet: async () => ({
    pwaMappingUrl: "https://pwa.abcdef.dyndns.dappnode.io",
    httpsDnpInstalled: true,
    isHttpsRunning: true,
    externalPointToDappmanager: true
  }),
  premiumPkgStatus: async () => ({
    premiumDnpInstalled: true,
    premiumDnpRunning: true
  }),
  premiumSetLicenseKey: async () => {},
  premiumGetLicenseKey: async () => ({
    key: "ABCDEF-123456-ABCDEF-123456-ABCDEF-V1",
    hash: "1234567890abcdef1234567890abcdef1234567890"
  }),
  premiumActivateLicense: async () => {},
  premiumDeactivateLicense: async () => {},
  premiumIsLicenseActive: async () => false,
  consensusClientsGetByNetworks: async () => {
    return {
      mainnet: "prysm.dnp.dappnode.eth",
      gnosis: "prysm-gnosis.dnp.dappnode.eth"
    };
  },
  executionClientsGetByNetworks: async () => {
    return {
      mainnet: "geth.dnp.dappnode.eth",
      gnosis: "nethermind-xdai.dnp.dappnode.eth"
    };
  },
  premiumBeaconBackupActivate: async () => {},
  premiumBeaconBackupDeactivate: async () => {},
  premiumBeaconBackupStatus: async (): Promise<Record<string, BeaconBackupNetworkStatus>> => {
    return {
      mainnet: {
        validatorLimit: 100,
        isActivable: true,
        timeUntilAvailable: 0,
        isActive: false,
        timeLeft: 2450
        // secondsUntilDeactivation is optional and can be omitted or set to undefined
      }
    };
  },
  keystoresGetByNetwork: async () => ({
    mainnet: { solo: ["0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef"] },
    hoodi: null
  }),
  validatorsFilterActiveByNetwork: async () => ({
    mainnet: { validators: ["0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef"] },
    hoodi: { validators: [] },
    gnosis: null
  }),

  validatorsDataByNetwork: async () => ({
    mainnet: {
      active: { validators: ["0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef"] },
      attesting: { validators: ["0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef"] },
      balances: {
        balances: {
          "0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef": "32000000000"
        }
      }
    },
    hoodi: {
      active: { validators: [] },
      attesting: { validators: [] },
      balances: { balances: {} }
    },
    gnosis: {
      active: null,
      attesting: null,
      balances: null
    }
  }),

  signerByNetworkGet: async () => ({
    mainnet: {
      isInstalled: true,
      brainRunning: true
    },
    hoodi: {
      isInstalled: true,
      brainRunning: false
    },
    gnosis: {
      isInstalled: false,
      brainRunning: false
    }
  }),
  disableHostScriptsGet: async () => false,
  uiTelemetryConsentGet: async () => true,
  uiTelemetryConsentSet: async () => {},
  mcpApiKeyGet: async () => ({ hasApiKey: false, mutatingToolsEnabled: false }),
  mcpApiKeyGenerate: async () => ({ apiKey: "mock-mcp-api-key" }),
  mcpApiKeyRemove: async () => ({ ok: true }),
  mcpMutatingToolsSet: async ({ enabled }) => ({ enabled })
};

export const calls: Routes = {
  ...namedSpacedCalls,
  ...otherCalls
};
