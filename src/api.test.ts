import { beforeEach, describe, expect, it, vi } from "vitest";

type Invoke = (cmd: string, args?: unknown) => Promise<unknown>;
const { invoke, Channel } = vi.hoisted(() => ({
  invoke: vi.fn<Invoke>(() => new Promise<unknown>(() => {})),
  Channel: class<T> {
    onmessage: (message: T) => void = () => {};
  },
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke, Channel }));
vi.mock("@tauri-apps/api/path", () => ({ homeDir: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
const { cloneRepo } = await import("./api");

beforeEach(() => {
  invoke.mockClear();
});

describe("cloneRepo", () => {
  it("holds a cancel until the backend has the clone, then sends it", async () => {
    const { cancel } = cloneRepo("https://example.com/x.git", "/code", "x", "everything", () => {});
    const [, args] = invoke.mock.calls[0] as [string, { id: number; onProgress: InstanceType<typeof Channel> }];
    cancel();
    await Promise.resolve();
    expect(invoke).toHaveBeenCalledTimes(1);

    args.onProgress.onmessage({ text: "Starting…", percent: null });
    await vi.waitFor(() => expect(invoke).toHaveBeenLastCalledWith("cancel_clone", { id: args.id }));
  });
});
