import React from "react";
import { title, subPaths } from "../data";
import { RouteType } from "types";
// Components
import Title from "components/Title";
import AutoUpdates from "./AutoUpdates";
import App from "./App";
import Security from "./Security";
import SystemUpdate from "./SystemUpdate";
import Ipfs from "./Ipfs";
import Ethereum from "./Ethereum";
import SystemInfo from "./SystemInfo";
import Profile from "./Profile";
import { Network } from "./Network";
import { Advanced } from "./Advanced";
import { FullBackup } from "./Backup";
import { SectionNavigator } from "components/SectionNavigator";
import Host from "./Host";
import { useApi } from "api";

const SystemRoot: React.FC = () => {
  const disableHostScripts = useApi.disableHostScriptsGet();
  const availableRoutes: RouteType[] = [
    {
      name: "Info",
      subPath: subPaths.info,
      element: <SystemInfo />
    },
    {
      name: "Auto updates",
      subPath: subPaths.autoUpdates,
      element: <AutoUpdates />
    },
    {
      name: "App",
      subPath: subPaths.app,
      element: <App />
    },
    {
      name: "Profile",
      subPath: subPaths.profile,
      element: <Profile />
    },
    {
      name: "Network",
      subPath: subPaths.network,
      element: <Network />
    },
    {
      name: "Update",
      subPath: subPaths.update,
      element: <SystemUpdate />
    },
    {
      name: "IPFS",
      subPath: subPaths.ipfs,
      element: <Ipfs />
    },
    {
      name: "Ethereum",
      subPath: subPaths.ethereum,
      element: <Ethereum />
    },
    {
      name: "Peers (legacy)",
      subPath: `${subPaths.peers}/*`, // legacy /system/add-ipfs-peer/* for backwards compatibility with old links
      element: <Ipfs />,
      hideSection: true
    },
    {
      name: "Security",
      subPath: subPaths.security,
      element: <Security />
    },
    {
      name: "Backup",
      subPath: subPaths.backup,
      element: <FullBackup />
    },
    // Remove host section if host scripts are disabled
    ...(disableHostScripts.data
      ? []
      : [
          {
            name: "Host",
            subPath: subPaths.host,
            element: <Host />
          }
        ]),
    {
      name: "Advanced",
      subPath: subPaths.advanced,
      element: <Advanced />
    }
  ];

  return (
    <>
      <Title title={title} />
      <SectionNavigator basePath="/system" routes={availableRoutes} />
    </>
  );
};

export default SystemRoot;
