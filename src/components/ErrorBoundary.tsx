import { Component, type ErrorInfo, type ReactNode } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { logError, openLogFolder } from "../api";

const NEW_ISSUE_URL = "https://github.com/nachoturngames/NachoGit/issues/new?template=bug_report.md";

interface State {
  error: Error | null;
}

/**
 * Catches errors thrown while rendering, so a bug shows a message and a way
 * back instead of a blank window. Repository state lives in git, not here, so
 * reloading loses nothing but the current view.
 */
export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: unknown): State {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    logError(`Render error: ${errorText(error)}${info.componentStack ?? ""}`);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <main className="crash" role="alert">
        <h1>Something went wrong</h1>
        <p>
          NachoGit hit a bug and couldn't show this screen. Your repositories are fine: nothing is lost by reloading.
        </p>
        <pre className="git-output">{errorText(error)}</pre>
        <div className="crash-actions">
          <button className="primary" onClick={() => window.location.reload()}>
            Reload NachoGit
          </button>
          <button
            className="secondary"
            onClick={() => void openLogFolder().catch((e) => logError(`Couldn't open the log folder: ${e}`))}
          >
            Open log folder
          </button>
        </div>
        <p className="muted">
          Please{" "}
          <button className="link" onClick={() => void openUrl(NEW_ISSUE_URL)}>
            report it
          </button>{" "}
          and attach the log file from the log folder.
        </p>
      </main>
    );
  }
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.stack?.includes(error.message) ? error.stack : `${error}\n${error.stack}`;
  return String(error);
}
