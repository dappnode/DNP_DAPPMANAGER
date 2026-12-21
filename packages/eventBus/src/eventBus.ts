import { EventEmitter } from "events";
import { mapValues } from "lodash-es";
import { InstalledPackageData, ProgressLog, UserActionLog, PackageNotification, DirectoryItem } from "@dappnode/types";

interface EventTypes {
  directory: DirectoryItem[];
  registry: DirectoryItem[];
  logUi: ProgressLog;
  logUserAction: UserActionLog;
  notification: PackageNotification;
  packages: InstalledPackageData[];
  packagesModified: { dnpNames: string[]; removed?: boolean };
  // Events without arguments
  telegramStatusChanged: void;
  initializedDb: void;
  requestAutoUpdateData: void;
  requestDevices: void;
  requestPackages: void;
  requestSystemInfo: void;
  runEthClientInstaller: {
    prevExecClientDnpName?: string;
  };
  runEthicalMetricsInstaller: void;
  runNatRenewal: void;
  runStakerCacheUpdate: { dnpName: string };
  ethRepositoryChanged: void;
  ipfsRepositoryChanged: void;
}

const eventBusData: { [P in keyof EventTypes]: Record<string, never> } = {
  directory: {},
  registry: {},
  logUi: {},
  logUserAction: {},
  notification: {},
  packages: {},
  packagesModified: {},
  // Events without arguments
  telegramStatusChanged: {},
  initializedDb: {},
  requestAutoUpdateData: {},
  requestDevices: {},
  requestPackages: {},
  requestSystemInfo: {},
  runEthClientInstaller: {},
  runEthicalMetricsInstaller: {},
  runNatRenewal: {},
  runStakerCacheUpdate: {},
  ethRepositoryChanged: {},
  ipfsRepositoryChanged: {}
};

const eventEmitter = new EventEmitter();

type GetEventBus<T> = {
  [P in keyof T]: {
    on: (listener: T[P] extends void ? () => void | Promise<void> : (arg: T[P]) => void | Promise<void>) => void;
    emit: T[P] extends void ? () => void : (arg: T[P]) => void;
  };
};

export type EventBus = GetEventBus<EventTypes>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type EventArg = any;

export const eventBus: EventBus = mapValues(eventBusData, (_, eventName) => ({
  on: (listener: (...args: EventArg[]) => void | Promise<void>): void => {
    eventEmitter.on(eventName, async (...args: EventArg[]) => {
      try {
        await listener(...args);
      } catch (e) {
        // Do not use the logger module to avoid circular dependencies
        console.error(`Error on event '${eventName}'`, e);
      }
    });
  },

  emit: (...args: EventArg[]): void => {
    eventEmitter.emit(eventName, ...args);
  }
}));
