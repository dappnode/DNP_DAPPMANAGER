import React, { useCallback, useEffect, useState } from "react";
import { Route, useLocation, useNavigate } from "react-router-dom";
import { startApi, apiAuth, LoginStatus } from "api";
// Components
import { ToastContainer } from "react-toastify";
import NotificationsMain from "./components/NotificationsMain";
import ErrorBoundary from "./components/ErrorBoundary";
import Loading from "components/Loading";
import Welcome from "components/welcome/Welcome";
import SideBar from "components/sidebar/SideBar";
import { TopBar } from "components/topbar/TopBar";
// Pages
import { pages } from "./pages";
import { Login } from "./start-pages/Login";
import { Register } from "./start-pages/Register";
import { NoConnection } from "start-pages/NoConnection";
// Types
import { AppContextIface, Theme } from "types";
import Smooth from "components/Smooth";
import { PwaPermissionsAlert, PwaPermissionsModal } from "components/PwaPermissions";
import { LocalProxyBanner } from "pages/wifi/components/localProxying/LocalProxyBanner";
import { HostOsEndOfLifeBanner } from "components/HostOsEndOfLifeBanner";
import { FloatingChatLauncher } from "pages/nexus/components/FloatingChatLauncher";
import { NexusChatProvider } from "pages/nexus/components/ChatPanel";
import NexusAuthCallback from "pages/nexus/components/NexusAuthCallback";
import { NEXUS_AUTH_CALLBACK_PATH } from "pages/nexus/auth";
// Grafana Faro for frontend monitoring and tracing
import { FaroRoutes } from "@grafana/faro-react";
import { useUiTelemetryConsent } from "hooks/useUiTelemetryConsent";

export const AppContext = React.createContext<AppContextIface>({
  theme: "light",
  toggleTheme: () => {}
});

const useLocalStorage = <T extends string>(
  key: string,
  initialValue: T
): [T, React.Dispatch<React.SetStateAction<T>>] => {
  const [storedValue, setStoredValue] = useState<T>(() => {
    try {
      const item = window.localStorage.getItem(key);
      // Assert that either the item or initialValue is of type T
      return (item as T) || initialValue;
    } catch (error) {
      console.error(error);
      return initialValue;
    }
  });

  useEffect(() => {
    window.localStorage.setItem(key, storedValue);
  }, [key, storedValue]);

  return [storedValue, setStoredValue];
};

function MainApp({ username }: { username: string }) {
  // App is the parent container of any other component.
  // If this re-renders, the whole app will. So DON'T RERENDER APP!
  // Check ONCE what is the status of the VPN and redirect to the login page.

  // Sync Faro telemetry state with user consent from DB
  useUiTelemetryConsent();

  const [screenWidth, setScreenWidth] = useState(window.innerWidth);
  const [theme, setTheme] = useLocalStorage<Theme>("theme", "light");

  useEffect(() => {
    const handleResize = () => setScreenWidth(window.innerWidth);
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, []);

  // Scroll to top on pathname change
  const screenLocation = useLocation();
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [screenLocation.pathname]);
  const isNexusPage = screenLocation.pathname === "/nexus" || screenLocation.pathname.startsWith("/nexus/");

  const appContext: AppContextIface = {
    theme,
    toggleTheme: () => setTheme((curr: Theme) => (curr === "light" ? "dark" : "light"))
  };

  useEffect(() => {
    const html = document.documentElement;
    const body = document.body;

    html.classList.remove("light", "dark");
    body.classList.remove("light", "dark");

    html.classList.add(theme);
    body.classList.add(theme);
    // Bootstrap utilities and portals (modals, dropdowns) also need the active theme.
    html.dataset.bsTheme = theme;
  }, [theme]);

  return (
    <AppContext.Provider value={appContext}>
      <NexusChatProvider>
        <div className="body" id={theme}>
          <SideBar screenWidth={screenWidth} />
          <TopBar username={username} appContext={appContext} />
          <div id="main" className={isNexusPage ? "main-no-floating-chat-clearance" : undefined}>
            <ErrorBoundary>
              <LocalProxyBanner />
              <HostOsEndOfLifeBanner />
              <NotificationsMain />
            </ErrorBoundary>
            <PwaPermissionsAlert />
            <FaroRoutes>
              {/** Provide the app context only to the dashboard (where the modules switch is handled) */}
              {Object.values(pages).map(({ RootComponent, rootPath }) => (
                <Route
                  key={rootPath}
                  path={rootPath}
                  element={
                    // Keyed so a page that crashed does not leave its error on every other page
                    <ErrorBoundary key={rootPath}>
                      <RootComponent />
                    </ErrorBoundary>
                  }
                />
              ))}
              {/* Redirection for routes with hashes */}
              {/* 404 routes redirect to dashboard or default page */}
              <Route path="*" element={<DefaultRedirect />} />
            </FaroRoutes>
          </div>

          {/* Place here non-page components */}
          <Welcome />
          <Smooth />
          <PwaPermissionsModal />
          <ToastContainer />
          <FloatingChatLauncher />
        </div>
      </NexusChatProvider>
    </AppContext.Provider>
  );
}

function DefaultRedirect() {
  const navigate = useNavigate();
  const location = useLocation();

  useEffect(() => {
    if (location.pathname === "/") {
      navigate("/dashboard", { replace: true });
    }
  }, [location, navigate]);

  return null;
}

export default function App() {
  const location = useLocation();
  if (location.pathname === NEXUS_AUTH_CALLBACK_PATH) return <NexusAuthCallback />;
  return <AuthenticatedApp />;
}

function AuthenticatedApp() {
  const [loginStatus, setLoginStatus] = useState<LoginStatus>();
  // Handles the login, register and connecting logic. Nothing else will render
  // Until the app has been logged in
  const isLoggedIn = loginStatus?.status === "logged-in";
  const isError = loginStatus?.status === "error";

  const onFetchLoginStatus = useCallback(async () => {
    try {
      setLoginStatus(await apiAuth.fetchLoginStatus());
    } catch (e) {
      console.error("Error on fetchLoginStatus", e);
    }
  }, []);

  useEffect(() => {
    onFetchLoginStatus();
  }, [onFetchLoginStatus]);

  // Start API and Socket.io once user has logged in
  useEffect(() => {
    if (isLoggedIn) startApi(onFetchLoginStatus).catch((e) => console.error("Error on startApi", e));
  }, [isLoggedIn, onFetchLoginStatus]);

  // Keep retrying if there is a loggin error, probably due a network error
  useEffect(() => {
    if (!isError) return;

    let timeToNext = 500;
    let timeout: unknown;
    const recursiveTimeout = () => {
      onFetchLoginStatus();
      timeout = setTimeout(recursiveTimeout, (timeToNext *= 2));
    };
    recursiveTimeout();
    return () => clearTimeout(timeout as number);
  }, [isError, onFetchLoginStatus]);

  if (!loginStatus) {
    return <Loading steps={["Opening connection"]} />;
  }

  switch (loginStatus.status) {
    case "logged-in":
      return <MainApp username={loginStatus.username} />;
    case "not-logged-in":
      return <Login refetchStatus={onFetchLoginStatus} />;
    case "not-registered":
      return <Register refetchStatus={onFetchLoginStatus} />;
    case "error":
      return <NoConnection error={loginStatus.error} />;
    default:
      return <NoConnection />;
  }
}
