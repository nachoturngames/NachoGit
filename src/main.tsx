import React from "react";
import ReactDOM from "react-dom/client";
import "@fontsource-variable/inter";
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/500.css";
import App from "./App";
import { logError } from "./api";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { applyTheme, resolveTheme, savedTheme, systemIsLight } from "./lib/theme";

// Before the first paint, so a light theme doesn't start dark.
applyTheme(resolveTheme(savedTheme(), systemIsLight()));

// Errors outside rendering (event handlers, promises nobody awaited) don't
// reach the error boundary; log them so a bug report can include them.
window.addEventListener("error", (e) => logError(`Uncaught error: ${e.error?.stack ?? e.message}`));
window.addEventListener("unhandledrejection", (e) =>
  logError(`Unhandled rejection: ${e.reason instanceof Error ? e.reason.stack : String(e.reason)}`),
);

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);
