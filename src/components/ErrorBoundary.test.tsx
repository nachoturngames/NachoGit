import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ logError: vi.fn(), openLogFolder: vi.fn(() => Promise.resolve()) }));
vi.mock("../api", () => api);
const openUrl = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl }));

const { ErrorBoundary } = await import("./ErrorBoundary");

function Broken(): never {
  throw new Error("cannot read properties of undefined (reading 'commits')");
}

describe("ErrorBoundary", () => {
  beforeEach(() => {
    // React reports caught render errors on the console too.
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    api.logError.mockClear();
  });

  it("renders its children when nothing goes wrong", () => {
    render(
      <ErrorBoundary>
        <p>All good</p>
      </ErrorBoundary>,
    );
    expect(screen.getByText("All good")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows the error instead of a blank window, and logs it", () => {
    render(
      <ErrorBoundary>
        <Broken />
      </ErrorBoundary>,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("Something went wrong");
    expect(screen.getByText(/reading 'commits'/)).toBeInTheDocument();
    expect(api.logError).toHaveBeenCalledWith(expect.stringMatching(/^Render error: .*reading 'commits'.*Broken/s));
  });

  it("reloads, opens the log folder, and links to a new issue", async () => {
    const user = userEvent.setup();
    const reload = vi.fn();
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, reload });
    render(
      <ErrorBoundary>
        <Broken />
      </ErrorBoundary>,
    );

    await user.click(screen.getByRole("button", { name: "Reload NachoGit" }));
    expect(reload).toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Open log folder" }));
    expect(api.openLogFolder).toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "report it" }));
    expect(openUrl).toHaveBeenCalledWith(expect.stringContaining("github.com/nachoturngames/NachoGit/issues/new"));
  });
});
