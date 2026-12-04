import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { I18nProvider } from "./components/I18nContext";
import "./index.css";

function detectMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const uaPlatform = (
    navigator as Navigator & { userAgentData?: { platform?: string } }
  ).userAgentData?.platform;
  return /mac/i.test(uaPlatform || navigator.platform || navigator.userAgent);
}

if (typeof document !== "undefined") {
  document.documentElement.dataset.platform = detectMacPlatform() ? "macos" : "desktop";
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <ErrorBoundary>
      <I18nProvider>
        <App />
      </I18nProvider>
    </ErrorBoundary>
  </React.StrictMode>,
);
