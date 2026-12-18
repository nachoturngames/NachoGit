import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PullRequests, RepoSnapshot } from "./types";

const answers: ((pulls: PullRequests) => void)[] = [];
const pullRequests = vi.fn(() => new Promise<PullRequests>((resolve) => answers.push(resolve)));
vi.mock("./api", () => ({ pullRequests, logError: vi.fn() }));
const { usePulls } = await import("./usePulls");

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("doesn't let a slow answer replace a newer one", async () => {
  const repo = { path: "/repo", remotes: [], refs: [] } as unknown as RepoSnapshot;
  const { result } = renderHook(() => usePulls(repo, true));
  act(() => void vi.advanceTimersByTime(20_000));
  act(() => void window.dispatchEvent(new Event("focus")));
  expect(answers).toHaveLength(2);
  const pulls = (retryIn: number | null) =>
    ({ kind: "github", list: [], more: false, signIn: null, retryIn }) as PullRequests;
  const newer = pulls(null);
  await act(async () => answers[1](newer));
  await act(async () => answers[0](pulls(5)));
  expect(result.current.pulls).toBe(newer);
});

it("asks again on coming back when the time to came while the window was hidden", async () => {
  answers.length = 0;
  pullRequests.mockClear();
  const repo = { path: "/repo", remotes: [], refs: [] } as unknown as RepoSnapshot;
  renderHook(() => usePulls(repo, true));
  await act(async () => answers[0]({ kind: "github", list: [], more: false, signIn: null, retryIn: 5 }));
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  act(() => void vi.advanceTimersByTime(6_000));
  expect(pullRequests).toHaveBeenCalledTimes(1);
  hidden.mockReturnValue(false);
  // Sooner than the 15 seconds that make a list stale on their own.
  act(() => void document.dispatchEvent(new Event("visibilitychange")));
  expect(pullRequests).toHaveBeenCalledTimes(2);
  hidden.mockRestore();
});
