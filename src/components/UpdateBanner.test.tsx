import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const check = vi.fn();
const relaunch = vi.fn();
vi.mock("@tauri-apps/plugin-updater", () => ({ check: () => check() }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: () => relaunch() }));
const ask = vi.fn();
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: (message: string) => ask(message) }));
const busyTerminals = vi.fn(() => Promise.resolve<{ id: number; name: string }[]>([]));
vi.mock("../api", () => ({ busyTerminals, logError: vi.fn() }));

const { UpdateBanner } = await import("./UpdateBanner");

const available = () => ({
  version: "0.2.0",
  download: vi.fn(() => Promise.resolve()),
  install: vi.fn(() => Promise.resolve()),
});

describe("UpdateBanner", () => {
  beforeEach(() => {
    // Development builds skip the check, and tests run as one.
    vi.stubEnv("DEV", false);
    check.mockReset();
    relaunch.mockReset();
    ask.mockReset();
    busyTerminals.mockResolvedValue([]);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("shows nothing when there's no update or the check fails", async () => {
    check.mockResolvedValueOnce(null);
    const { container, unmount } = render(<UpdateBanner />);
    await vi.waitFor(() => expect(check).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
    unmount();

    vi.spyOn(console, "warn").mockImplementation(() => {});
    check.mockRejectedValueOnce(new Error("offline"));
    const second = render(<UpdateBanner />);
    await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(2));
    expect(second.container).toBeEmptyDOMElement();
  });

  it("doesn't check in development", () => {
    vi.stubEnv("DEV", true);
    render(<UpdateBanner />);
    expect(check).not.toHaveBeenCalled();
  });

  it("installs the update with progress, then restarts", async () => {
    const user = userEvent.setup();
    let progress!: (event: unknown) => void;
    let finish!: () => void;
    const update = {
      version: "0.2.0",
      install: vi.fn(() => Promise.resolve()),
      download: vi.fn((onEvent: (event: unknown) => void) => {
        progress = onEvent;
        return new Promise<void>((resolve) => (finish = resolve));
      }),
    };
    check.mockResolvedValueOnce(update);
    render(<UpdateBanner />);

    await user.click(await screen.findByRole("button", { name: "Install and restart" }));
    progress({ event: "Started", data: { contentLength: 200 } });
    progress({ event: "Progress", data: { chunkLength: 50 } });
    expect(await screen.findByText("Installing NachoGit 0.2.0 (25%)")).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();

    finish();
    await vi.waitFor(() => expect(relaunch).toHaveBeenCalled());
  });

  it("asks before a restart that would stop what runs in terminals", async () => {
    const user = userEvent.setup();
    const update = available();
    check.mockResolvedValueOnce(update);
    busyTerminals.mockResolvedValue([{ id: 1, name: "web" }]);
    render(<UpdateBanner />);

    ask.mockResolvedValueOnce(false);
    await user.click(await screen.findByRole("button", { name: "Install and restart" }));
    await vi.waitFor(() => expect(ask).toHaveBeenCalledWith(expect.stringContaining("web")));
    expect(update.download).not.toHaveBeenCalled();

    ask.mockResolvedValueOnce(true);
    await user.click(screen.getByRole("button", { name: "Install and restart" }));
    await vi.waitFor(() => expect(relaunch).toHaveBeenCalled());
    // Once is enough for the same programs.
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it("asks again about what was started during the download", async () => {
    const user = userEvent.setup();
    const update = available();
    check.mockResolvedValueOnce(update);
    update.download.mockImplementationOnce(() => {
      busyTerminals.mockResolvedValue([{ id: 7, name: "api" }]);
      return Promise.resolve();
    });
    render(<UpdateBanner />);

    ask.mockResolvedValueOnce(false);
    await user.click(await screen.findByRole("button", { name: "Install and restart" }));
    await vi.waitFor(() => expect(ask).toHaveBeenCalledWith(expect.stringContaining("api")));
    expect(update.install).not.toHaveBeenCalled();

    // What's downloaded is kept for the next try.
    ask.mockResolvedValueOnce(true);
    await user.click(await screen.findByRole("button", { name: "Install and restart" }));
    await vi.waitFor(() => expect(relaunch).toHaveBeenCalled());
    expect(update.download).toHaveBeenCalledTimes(1);
  });

  it("asks when it can't tell what's running", async () => {
    const user = userEvent.setup();
    const update = available();
    check.mockResolvedValueOnce(update);
    busyTerminals.mockRejectedValue("no answer");
    render(<UpdateBanner />);

    ask.mockResolvedValueOnce(false);
    await user.click(await screen.findByRole("button", { name: "Install and restart" }));
    await vi.waitFor(() => expect(ask).toHaveBeenCalledWith(expect.stringContaining("couldn't check")));
    expect(update.download).not.toHaveBeenCalled();
  });

  it("offers to try again when installing fails", async () => {
    const user = userEvent.setup();
    const update = { version: "0.2.0", download: vi.fn().mockRejectedValue("signature mismatch") };
    check.mockResolvedValueOnce(update);
    render(<UpdateBanner />);

    await user.click(await screen.findByRole("button", { name: "Install and restart" }));
    expect(await screen.findByText(/Couldn't install NachoGit 0.2.0: signature mismatch/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
    expect(relaunch).not.toHaveBeenCalled();
  });

  it("hides while asked to, without losing what it found", async () => {
    check.mockResolvedValueOnce(available());
    const { container, rerender } = render(<UpdateBanner hidden />);
    await vi.waitFor(() => expect(check).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
    rerender(<UpdateBanner />);
    expect(await screen.findByText("NachoGit 0.2.0 is available.")).toBeInTheDocument();
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("goes away on Later", async () => {
    const user = userEvent.setup();
    check.mockResolvedValueOnce(available());
    const { container } = render(<UpdateBanner />);
    await user.click(await screen.findByRole("button", { name: "Later" }));
    expect(container).toBeEmptyDOMElement();
  });
});
