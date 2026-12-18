import { ContainerState } from "./pkg.js";
import { ComposeNetworks, ComposeServiceNetworks, PackageEnvs } from "./compose.js";
import { Manifest, Dependencies, ChainDriver, PackageBackup, ManifestUpdateAlert } from "./manifest.js";
import { SetupWizard } from "./setupWizard.js";
import { NotificationsSettingsAllDnps } from "./notifications.js";

/**
 * Take into account the following tags to document the new types inside this file
 * @see https://tsdoc.org/pages/tags/deprecated/
 */

/**
 * =====================
 * HTTPS portal mappings
 * =====================
 */

export interface HttpsPortalMapping {
  fromSubdomain: string;
  dnpName: string;
  serviceName: string;
  port: number;
  external: boolean; // If the service is exposed to the internet
  auth?: {
    username: string;
    password: string;
  };
}

export interface ExposableServiceInfo extends HttpsPortalMapping {
  /** Example: `"Geth JSON RPC"` */
  name: string;
  /** Example: `"JSON RPC endpoint for Geth mainnet"` */
  description: string;
}

export interface ExposableServiceManifestInfo {
  name: string;
  description?: string;
  serviceName?: string;
  fromSubdomain?: string;
  port: number;
  exposeByDefault?: boolean;
  external?: boolean;
}

export interface ExposableServiceMapping extends ExposableServiceInfo {
  exposed: boolean;
}

/**
 * ===============
 * Ethical Metrics
 * ===============
 */

export interface EthicalMetricsConfig {
  enabled: boolean;
  mail: string | null;
  tgChannelId: string | null;
}

/**
 * ============
 * AUTH session
 * ============
 */
export interface LoginStatusReturn {
  username: string;
  isAdmin: boolean;
}

/**
 * ====
 * WIFI
 * ====
 */

export interface WifiReport {
  info: string;
  isDefaultPassphrase: boolean;
  isRunning: boolean;
  report?: {
    lastLog: string;
    exitCode: number | null;
  };
}

export interface CurrentWifiCredentials {
  ssid: string;
  password: string;
}

/**
 * =========
 * WIREGUARD
 * =========
 */

export interface WireguardDeviceCredentials {
  /**
   * Raw config file in plaintext
   * ```txt
   * [Interface]
   * Address = 172.34.1.2
   * PrivateKey = AAAAABBBBBAAAAABBBBBAAAAABBBBBAAAAABBBBBAAA=
   * ListenPort = 51820
   * DNS = 172.33.1.2
   *
   * [Peer]
   * PublicKey = AAAAABBBBBAAAAABBBBBAAAAABBBBBAAAAABBBBBAAA=
   * Endpoint = aaaabbbbaaaabbbb.dyndns.dappnode.io:51820
   * AllowedIPs = 172.33.0.0/16
   * ```
   */
  configRemote: string;
  configLocal: string;
}

/**
 * ===
 * SSH
 * ===
 */

export type ShhStatus = "enabled" | "disabled";

/**
 * =======
 * DEVICES
 * =======
 */

export type VpnDeviceAdminPassword = { hasChangedPassword: true } | { hasChangedPassword: false; password: string };

export type VpnDevice = { id: string; admin: false } | ({ id: string; admin: true } & VpnDeviceAdminPassword);

export type VpnDeviceCredentials = VpnDevice & {
  url: string;
};

/**
 * ==========================
 * SMART CONTRACT - DIRECTORY
 * ==========================
 * [NOTE] Items MUST be ordered by the directory order
 * - featured #0
 * - featured #1
 * - whitelisted #0
 * - whitelisted #1
 * - whitelisted #2
 * - other #0
 * - other #1
 *
 * [NOTE] Search result will never show up in the directory listing,
 * they will appear in a future dropdown under the searchbar
 */

/**
 * Information immediatelly available in the directory smart contract
 */
interface DirectoryItemBasic {
  index: number;
  name: string;
  whitelisted: boolean;
  isFeatured: boolean;
}
export interface DirectoryItemOk extends DirectoryItemBasic {
  status: "ok";
  description: string; // = metadata.shortDescription || metadata.description
  avatarUrl: string; // Must be URL to a resource in a DAPPMANAGER API
  isInstalled: boolean; // Show "UPDATE"
  isUpdated: boolean; // Show "UPDATED"
  featuredStyle?: {
    featuredBackground?: string;
    featuredColor?: string;
    featuredAvatarFilter?: string;
  };
  categories: string[];
}

export interface DirectoryItemError extends DirectoryItemBasic {
  status: "error";
  message: string;
}

export type DirectoryItem = DirectoryItemOk | DirectoryItemError;

export interface RequestStatus {
  loading?: boolean;
  error?: string;
  success?: boolean;
}

/**
 * ================
 * DOCKER - COMPOSE
 * ================
 */

/**
 * User settings in compose file
 */
export interface UserSettings {
  environment?: {
    [serviceName: string]: {
      /**
       * ```js
       * { MODE: "VALUE_SET_BEFORE" }
       * ```
       */
      [envName: string]: string; // Env value
    };
  };
  portMappings?: {
    [serviceName: string]: {
      /**
       * ```js
       * { "8443": "8443", "8443/udp": "8443" },
       * ```
       */
      [containerPortAndType: string]: string; // Host port
    };
  };
  namedVolumeMountpoints?: {
    /**
     * ```js
     * { data: "/media/usb0" }
     * ```
     */
    [volumeName: string]: string; // Host absolute path to mountpoint
  };
  allNamedVolumeMountpoint?: string; // mountpoint
  fileUploads?: {
    [serviceName: string]: {
      /**
       * ```js
       * { "/usr/src/app/config.json": "data:text/plain;base64,SGVsbG8sIFdvcmxkIQ%3D%3D" }
       * ```
       */
      [containerPath: string]: string; // dataURL
    };
  };

  // For keeping staker network in case client is selected
  networks?: {
    rootNetworks: ComposeNetworks;
    serviceNetworks: { [serviceName: string]: ComposeServiceNetworks };
  };

  domainAlias?: string[]; // ["fullnode", "my-custom-name"]
  // ### DEPRECATED Kept for legacy compatibility
  legacyBindVolumes?: {
    [serviceName: string]: {
      [volumeName: string]: string; // Host vol name to host bind absolute path
    };
  };
}

/**
 * =========
 * INSTALLER
 * =========
 */

/**
 * CompatibleDnps is a map of DNP names to the versions that are compatible
 */
export interface CompatibleDnps {
  [dnpName: string]: { from?: string; to: string };
  // "bitcoin.dnp.dappnode.eth": { from: "0.2.5"; to: "0.2.6" };
  // "ln.dnp.dappnode.eth": { from: null; to: "0.2.2" };
}

export interface RequestedDnp {
  dnpName: string; // "bitcoin.dnp.dappnode.eth"
  reqVersion: string; // origin or semver: "/ipfs/Qm611" | "0.2.3"
  semVersion: string; // Always a semver: "0.2.3"
  origin?: string; // "/ipfs/Qm"
  avatarUrl: string; // "http://dappmanager.dappnode/avatar/Qm7763518d4";
  // Setup
  setupWizard?: SetupWizardAllDnps;
  settings: UserSettingsAllDnps; // MUST include the previous user settings
  notificationsSettings?: NotificationsSettingsAllDnps;
  // Additional data
  imageSize: number;
  isUpdated: boolean;
  isInstalled: boolean;
  installedVersion?: string;
  // Decoupled metadata
  manifest: Manifest;
  specialPermissions: SpecialPermissionAllDnps;
  // Request status and dependencies
  compatible: {
    requiresCoreUpdate: boolean;
    requiresDockerUpdate: boolean;
    packagesToBeUninstalled: string[];
    resolving: boolean;
    isCompatible: boolean; // false;
    error: string; // "LN requires incompatible dependency";
    dnps: CompatibleDnps;
  };
  available: {
    isAvailable: boolean; // false;
    message: string; // "LN image not available";
  };

  /** SignedSafe = signed or from a safe origin */
  signedSafe: Record<DnpName, { safe: boolean; message: string }>;
  /** Requested DNP plus all their dependencies are either signed or from a safe origin */
  signedSafeAll: boolean;
}

export interface UserSettingsAllDnps {
  [dnpName: string]: UserSettings;
}

export type DnpName = string;

export interface SetupWizardAllDnps {
  [dnpName: string]: SetupWizard;
}

/**
 * =====
 * PORTS
 * =====
 */

export enum PortProtocol {
  UDP = "UDP",
  TCP = "TCP"
}

export interface UpnpPortMapping {
  protocol: PortProtocol;
  exPort: string;
  inPort: string;
  ip: string;
}

interface BasicPortMapping {
  host?: number;
  container: number;
  protocol: PortProtocol;
}

export interface PortMapping extends BasicPortMapping {
  ephemeral?: boolean;
  ip?: string;
  deletable?: boolean;
}

export interface PackagePort {
  portNumber: number;
  protocol: PortProtocol;
}

export interface UpnpPortMapping {
  protocol: PortProtocol;
  exPort: string;
  inPort: string;
  ip: string;
}

export interface TablePortsStatus {
  port: number;
  protocol: PortProtocol;
  serviceName: string;
  dnpName: string;
  message?: string;
}

export interface ApiTablePortStatus extends TablePortsStatus {
  status: ApiStatus;
}

export interface UpnpTablePortStatus extends TablePortsStatus {
  status: UpnpStatus;
}

// ApiStatus data structure is different than UpnpStatus because we want to attach an error message
export type ApiStatus =
  | "open"
  | "closed"
  | "unknown" // port not found or protocol UDP
  | "error"; // error from/fetching the API

// unknown => port not found. not-available => UPnP disabled or not recognized
export type UpnpStatus = "open" | "closed";

/**
 * =======
 * VOLUMES
 * =======
 */

export interface VolumeMapping {
  host: string; // path
  container: string; // dest
  name?: string;
}

// An array of mountpoints MUST include one with the host (mountpoint = "")
export interface MountpointData {
  mountpoint: string; // "/media/usb0", mountpoint = "" means host (default)
  use: string; // "89%"
  used: number; // 198642520
  total: number; // 235782040
  free: number; // 25092776
  vendor: string; // "ATA", "SanDisk"
  model: string; // "CT500MX500SSD4", "Ultra_USB_3.0"
}

export interface HostVolumeGroupReport {
  report: {
    vg: HostVolumeGroup[];
  }[];
}

export interface HostVolumeGroup {
  vg_name: string;
  vg_size: string;
}

export interface HostLogicalVolumeReport {
  report: {
    lv: HostLogicalVolume[];
  }[];
}

export interface HostLogicalVolume {
  lv_name: string;
  vg_name: string;
  lv_size: string;
}

export interface VolumeOwnershipData {
  name: string; // "gethdnpdappnodeeth_geth", Actual name to call delete on
  owner?: string; // "geth.dnp.dappnode.eth", Actual name of the owner
}

export interface VolumeData extends VolumeOwnershipData {
  internalName?: string; // "data", Volume name as referenced inside the compose
  createdAt: number; // 1569346006000,
  size?: number; // 161254123,
  refCount?: number; // 2
  isOrphan: boolean; // if no container is using it
  mountpoint: string; // "/dev1/data",
  // Mountpoint extended data
  fileSystem?: MountpointData;
}

/**
 * ========
 * PACKAGES
 * ========
 */

export interface PackageContainer {
  /**
   * Docker container ID
   * ```
   * "3edc051920c61e02ff9c42cf35caf4f48f693d65f44d6652de29e9024f051405"
   * ```
   */
  containerId: string;
  /**
   * Docker container name
   * ```
   * "DAppNodeCore-mypackage.dnp.dappnode.eth"
   * ```
   */
  containerName: string;
  /**
   * ENS domain name of this container's package
   * ```
   * "mypackage.dnp.dappnode.eth"
   * ```
   */
  dnpName: string;
  /**
   * Docker compose service name of this container, as declared in its package docker-compose
   * ```
   * "frontend"
   * ```
   */
  serviceName: string;
  /**
   * Name given by the user when installing an instance of a package
   * ```
   * "my-package-test-instance"
   * ```
   */
  instanceName: string;
  /**
   * Semantic version of this container's package
   * ```
   * "0.1.0"
   * ```
   */
  version: string;

  // Docker data
  created: number;
  image: string;
  ip?: string; // IP of the DNP in the dappnode network
  privateIp?: string; // IP of the DNP in the private network
  state: ContainerState;
  running: boolean;
  exitCode: number | null;
  ports: PortMapping[];
  volumes: VolumeMapping[];
  networks: { name: string; ip: string }[];

  // DAppNode package data
  isDnp: boolean;
  isCore: boolean;
  /** Installed locally for development without IPFS (see packageInstallDev) */
  isDev?: boolean;
  defaultEnvironment?: PackageEnvs;
  defaultPorts?: PortMapping[];
  defaultVolumes?: VolumeMapping[];
  dependencies: Dependencies;
  avatarUrl: string;
  origin?: string;
  chain?: ChainDriver;
  categories?: string[];
  domainAlias?: string[];
  canBeFullnode?: boolean;
  isMain?: boolean;
  dockerTimeout?: number;
  // Note: environment is only accessible doing a container inspect or reading the compose
  // envs?: PackageEnvs;
}

export interface InstalledPackageDataApiReturn extends InstalledPackageData {
  updateAvailable: UpdateAvailable | null;
}

export type InstalledPackageData = Pick<
  PackageContainer,
  | "dnpName"
  | "instanceName"
  | "version"
  | "isDnp"
  | "isCore"
  | "isDev"
  | "dependencies"
  | "avatarUrl"
  | "origin"
  | "chain"
  | "categories"
  | "domainAlias"
  | "canBeFullnode"
> & {
  containers: PackageContainer[];
};

export interface UpdateAvailable {
  newVersion: string;
  upstreamVersion?: string | string[];
}

export interface InstalledPackageDetailData extends InstalledPackageData {
  setupWizard?: SetupWizard;
  userSettings?: UserSettings;
  gettingStarted?: string;
  gettingStartedShow?: boolean;
  backup?: PackageBackup[];
  /** Checks if there are volumes to be removed on this DNP */
  areThereVolumesToRemove: boolean;
  dependantsOf: string[];
  updateAvailable: UpdateAvailable | null;
  notRemovable: boolean;
  // Non-indexed data
  manifest?: Manifest;
  /** Arbitrary data sent by the package */
  packageSentData: Record<string, string>;
}
export interface PackagePort {
  portNumber: number;
  protocol: PortProtocol;
}

export interface PortToOpen extends PackagePort {
  serviceName: string;
  dnpName: string;
}

/**
 * =============
 * NOTIFICATIONS
 * =============
 */

export type NotificationType = "danger" | "warning" | "success" | "info";
export interface PackageNotification {
  id: string; // "notification-id"
  type: NotificationType;
  title: string; // "Some notification"
  body: string; // "Some text about notification"
}
export interface PackageNotificationDb extends PackageNotification {
  timestamp: number;
  viewed: boolean;
}

export type UpdateType = "major" | "minor" | "patch" | null;

/**
 * UI Welcome flow status. Persists the info of which page the UI should show
 */
export type NewFeatureStatus = "pending" | "seen" | "skipped";

/**
 * ====
 * LOGS
 * ====
 */

export interface ProgressLog {
  id: string; // "ln.dnp.dappnode.eth@/ipfs/Qmabcdf", overall log id(to bundle multiple logs)
  dnpName: string; // "bitcoin.dnp.dappnode.eth", dnpName the log is referring to
  message: string; // "Downloading 75%", log message
  clear?: boolean; // to trigger the UI to clear the all logs of this id
}

export interface UserActionLog {
  level: "info" | "error";
  timestamp: number; // 1591095463341
  event: string; // "packageInstall.dnp.dappnode.eth"
  message: string; // "Successfully install DNP", { string } Returned message from the call function*
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  args: any[]; // { id: "dnpName" }, { object }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  result?: any; // If success: { data: "contents" }, {*} Returned result from the call function
  stack?: string; // If error: e.stack { string }
  // Additional properties to compress repeated logs (mainly errors)
  count?: number;
}

/**
 * ===========
 * AUTO UPDATE
 * ===========
 */

/**
 * Sample:
 * ```
 * settings = {
 *   "system-packages": { enabled: true }
 *   "my-packages": { enabled: true }
 *   "bitcoin.dnp.dappnode.eth": { enabled: false }
 * }
 * ```
 */
export interface AutoUpdateSettings {
  [dnpNameOrGroupId: string]: { enabled: boolean };
}

export interface AutoUpdateRegistryEntry {
  updated?: number;
  successful?: boolean;
}
export interface AutoUpdateRegistryDnp {
  [version: string]: AutoUpdateRegistryEntry;
}

/**
 * Sample:
 * ```
 * registry = {
 *   "core.dnp.dappnode.eth": {
 *     "0.2.4": { updated: 1563304834738, successful: true },
 *     "0.2.5": { updated: 1563304834738, successful: false }
 *   }, ...
 * }
 * ```
 */
export interface AutoUpdateRegistry {
  [dnpName: string]: AutoUpdateRegistryDnp;
}

export interface AutoUpdatePendingEntry {
  version?: string;
  firstSeen?: number;
  scheduledUpdate?: number;
  completedDelay?: boolean;
  errorMessage?: string;
}

/**
 * Sample:
 * ```
 * pending = {
 *   "core.dnp.dappnode.eth": {
 *     version: "0.2.4",
 *     firstSeen: 1563218436285,
 *     scheduledUpdate: 1563304834738,
 *     completedDelay: true
 *   },
 * ... },
 * ```
 */
export interface AutoUpdatePending {
  [dnpName: string]: AutoUpdatePendingEntry;
}

export interface AutoUpdateFeedback {
  inQueue?: boolean;
  manuallyUpdated?: boolean;
  scheduled?: number;
  updated?: number;
  errorMessage?: string;
}

/**
 * Sample:
 * ```
 * dnpsToShow = [{
 *   id: "system-packages",
 *   displayName: "System packages",
 *   enabled: true,
 *   feedback: {
 *     updated: 15363818244,
 *     manuallyUpdated: true,
 *     inQueue: true,
 *     scheduled: 15363818244
 *   }
 * }, ... ]
 * ```
 */
export interface AutoUpdateDataDnpView {
  id: string;
  displayName: string;
  enabled: boolean;
  feedback: AutoUpdateFeedback;
}

/**
 * Full auto-update data:
 * - settings: If auto-updates are enabled for a specific DNP or DNPs
 * - registry: List of executed auto-updates
 * - pending: Pending auto-update per DNP, can be already executed
 * - dnpsToShow: Parsed data to be shown in the UI
 */
export interface AutoUpdateDataView {
  settings: AutoUpdateSettings;
  registry: AutoUpdateRegistry;
  pending: AutoUpdatePending;
  dnpsToShow: AutoUpdateDataDnpView[];
}

/**
 * ===========
 * CORE UPDATE
 * ===========
 */

export interface DependencyListItem {
  name: string;
  from?: string;
  to: string;
  warningOnInstall?: string;
}

export interface CoreUpdateDataNotAvailable {
  available: false;
}
export interface CoreUpdateDataAvailable {
  available: true;
  type?: string;
  packages: DependencyListItem[];
  changelog: string;
  updateAlerts: ManifestUpdateAlert[];
  versionId: string;
  coreVersion: string;
}
export type CoreUpdateData = CoreUpdateDataNotAvailable | CoreUpdateDataAvailable;

/**
 * Releases types
 */

export interface PackageVersionData {
  version?: string;
  branch?: string;
  commit?: string;
}

/**
 * =============
 * HOST - DOCKER
 * =============
 */

export interface DockerUpgradeRequirements {
  isDockerInstalledThroughApt: boolean;
  isDockerInUnattendedUpgrades: boolean;
  dockerHostVersion: string;
  dockerLatestVersion?: string;
}

/**
 * ===========
 * HOST - DATA
 * ===========
 */

export interface HostDiagnoseItem {
  name: string;
  data: string;
}

export interface HostHardDisksReport {
  blockdevices: HostHardDisk[];
}

export interface HostHardDisk {
  name: string;
  size: string;
}

export interface RebootRequiredScript {
  rebootRequired: boolean;
  pkgs: string;
}

export interface HostInfoScript {
  dockerComposeVersion: string;
  dockerServerVersion: string;
  dockerCliVersion: string;
  os: string;
  versionCodename: string;
  architecture: string;
  kernel: string;
}

/**
 * Host OS release that no longer receives security updates
 */
export interface HostOsEndOfLife {
  /** Release name, e.g. "Debian 11 (bullseye)" */
  releaseName: string;
  /** Month the release stopped receiving security updates, e.g. "August 2026" */
  endOfLifeMonth: string;
  kernel: string;
  /** Whether the host can be upgraded in place to the next release from System > Host */
  canUpgradeInPlace: boolean;
}

export interface OsUpgradeRequirement {
  title: string;
  ok: boolean;
  message: string;
}

/**
 * - `interrupted`: the host went down in the middle of the upgrade, which must be resumed
 */
export type OsUpgradeState = "none" | "running" | "success" | "failed" | "interrupted";

export interface OsUpgradeStatus {
  state: OsUpgradeState;
  /** Step the upgrade is in, or was in when it stopped */
  step?: string;
  /** Release names, e.g. "Debian 11 (bullseye)" */
  from?: string;
  to?: string;
  startedAt?: string;
  finishedAt?: string;
  message?: string;
}

/**
 * In-place upgrade of the host OS to its next major release
 */
export interface OsUpgradeInfo {
  /** e.g. "Debian 11 (bullseye)" */
  currentRelease: string;
  /**
   * Next major release. Only set when the current release is end of life, or to
   * finish an upgrade that stopped half way
   */
  targetRelease?: string;
  /** A previous upgrade did not finish and must be resumed */
  isResume: boolean;
  requirements: OsUpgradeRequirement[];
  /** Things worth knowing that do not block the upgrade */
  warnings: string[];
  canStart: boolean;
  /** State of the last upgrade, or of the one running */
  status: OsUpgradeStatus;
}

export interface AvahiDaemonStatus {
  isAvahiRunning: boolean;
  isAvahiEnabled: boolean;
  avahiResolves: boolean;
}

export type LocalProxyingStatus = "running" | "stopped" | "crashed" | "https missing";

/**
 * Aggregated DAppNode system info
 */
export interface SystemInfo {
  // Git version data
  versionData: PackageVersionData;
  versionDataVpn: PackageVersionData;
  // Network params
  ip: string; // "85.84.83.82",
  name: string; // hostname
  dappnodeWebName: string; // It's a front-end value
  staticIp: string; // "85.84.83.82" | null,
  domain: string; // "1234acbd.dyndns.io",
  upnpAvailable: boolean;
  noNatLoopback: boolean;
  alertToOpenPorts: boolean;
  internalIp: string; // "192.168.0.1",
  // publicIp is used to check for internet connection after installation
  publicIp: string;
  // Domain maps
  fullnodeDomainTarget: string;
  // UI stats
  newFeatureIds: NewFeatureId[];
}

/**
 * Host machine Memory stats: filesystem, used, available, etc
 */
export interface HostStatMemory {
  total: number;
  used: number;
  free: number;
  usedPercentage: number;
}

/**
 * Host machine Disk stats: filesystem, used, available, etc
 */
export interface HostStatDisk {
  total: number;
  used: number;
  free: number;
  usedPercentage: number;
}

/**
 * Host machine CPU used
 */
export interface HostStatCpu {
  usedPercentage: number;
  numberOfCores: number;
  temperatureAverage: number;
}

export interface PublicIpResponse {
  publicIp: string;
}

export interface LocalIpResponse {
  localIp: string;
}

/**
 * ====
 * IPFS
 * ====
 */

export type DistributedFileSource = "ipfs" | "swarm" | "mirror";
export interface DistributedFile {
  hash: string; // Individual file CID for "ipfs". Needed for fetching the file from IPFS.
  source: DistributedFileSource;
  size: number;
  filename?: string; // Required for "mirror": filename within the package dir (e.g. "avatar.png")
  packageHash?: string; // Required for "mirror": package directory CID; mirror URL is {baseUrl}/{packageHash}/{filename}
}

export interface EthRpcEndpointStatus {
  ok: boolean;
  /** Why the node is not usable. Never contains its URL */
  error?: string;
}

export interface EthUserRpcEndpoint extends EthRpcEndpointStatus {
  /** Identifier to remove the node. Its URL is never returned, it can carry an API key */
  id: string;
  host: string;
}

export interface EthRpcEndpoints {
  localNode: EthRpcEndpointStatus;
  /** Nodes added by the user, in the order they are tried */
  userEndpoints: EthUserRpcEndpoint[];
  maxUserEndpoints: number;
}

export interface IpfsRepository {
  ipfsClientTarget: IpfsClientTarget;
  /** Remote gateways in priority order. */
  ipfsGateway: string[];
}

export enum IpfsClientTarget {
  local = "local",
  remote = "remote"
}

/**
 * ========
 * PACKAGES
 * ========
 */

// From https://nodejs.org/api/os.html#os_os_arch
export type NodeArch =
  | "arm"
  | "arm64"
  | "ia32"
  | "mips"
  | "mipsel"
  | "ppc"
  | "ppc64"
  | "s390"
  | "s390x"
  | "x32"
  | "x64";

interface ManifestImage {
  hash: string;
  size: number;
  path: string;
  volumes?: string[];
  ports?: string[];
  environment?: string[];
  /** FORBIDDEN FEATURE */
  external_vol?: string[];
  restart?: string;
  privileged?: boolean;
  cap_add?: string[];
  cap_drop?: string[];
  devices?: string[];
  subnet?: string;
  ipv4_address?: string;
  network_mode?: string;
  command?: string;
  labels?: string[];
}

// TODO: completely remove this interface and its usage
export interface ManifestWithImage extends Manifest {
  image: ManifestImage;
}

export interface SpecialPermission {
  name: string; // "Short description",
  details: string; // "Long description of the capabilitites"
  serviceName?: string; // Extra data
}

export interface SpecialPermissionAllDnps {
  [dnpName: string]: SpecialPermission[];
}

/**
 * Welcome wizard / setup flow
 * Available routes / views in the UI
 */
export type NewFeatureId =
  | "system-auto-updates"
  | "enable-ethical-metrics"
  | "change-host-password"
  | "enable-notifications"
  | "enable-ui-telemetry";

/**
 * =======
 * HANDLER
 * =======
 */

export interface RpcPayload {
  method: string;
  params: Args;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Args = any[];
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Result = any | void;
export interface LoggerMiddleware {
  onCall?: (route: string, args?: Args) => void;
  onSuccess?: (route: string, result: Result, args?: Args) => void;
  onError?: (route: string, error: Error, args?: Args) => void;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export interface RpcResponse<R = any> {
  result?: R;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  error?: { code: number; message: string; data?: any };
}

/**
 * ==
 * DB
 * ==
 */

export interface IdentityInterface {
  address: string;
  privateKey: string;
  publicKey: string;
}

/**
 * =====
 * UTILS
 * =====
 */

export type ContainerNames = { serviceName: string; dnpName: string };
