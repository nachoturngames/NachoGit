import { act, renderHook } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type { EngineProject, MissingMeta, StatusEntry, WorkingStatus } from "../types";

const scans: ((list: EngineProject[]) => void)[] = [];
const engineProjects = vi.fn(() => new Promise<EngineProject[]>((resolve) => scans.push(resolve)));
const checks: ((list: MissingMeta[]) => void)[] = [];
const missingCompanions = vi.fn(() => new Promise<MissingMeta[]>((resolve) => checks.push(resolve)));
vi.mock("../api", () => ({ engineProjects, missingCompanions }));
const { useEngines } = await import("./engines");

const godot: EngineProject = { engine: "godot", path: "", unignored: [".godot/"], notInLfs: [] };
const entry = (path: string): StatusEntry => ({ path, oldPath: null, status: "added" });
const status = (staged: string[], unstaged: string[] = []): WorkingStatus => ({
  staged: staged.map(entry),
  unstaged: unstaged.map((p) => ({ ...entry(p), status: "modified" })),
  conflicted: [],
  headId: "abc",
  headBranch: "main",
  upstream: null,
  ahead: 0,
  behind: 0,
  operation: null,
});

beforeEach(() => {
  vi.clearAllMocks();
  scans.length = 0;
  checks.length = 0;
});

it("keeps the latest scan when an older one finishes after it", async () => {
  const { result } = renderHook(() => useEngines("/repo", "abc", status([]), 0));
  void result.current.reload("/repo");
  expect(scans).toHaveLength(2);
  await act(async () => scans[1]([]));
  await act(async () => scans[0]([godot]));
  expect(result.current.projects).toEqual([]);
});

it("scans again each time the status is read while .gitignore is being edited", async () => {
  // Another edit to the file leaves the status as it was: the same object.
  const edited = status([], [".gitignore"]);
  const { rerender } = renderHook(({ reads }) => useEngines("/repo", "abc", edited, reads), {
    initialProps: { reads: 1 },
  });
  expect(engineProjects).toHaveBeenCalledTimes(1);
  rerender({ reads: 2 });
  expect(engineProjects).toHaveBeenCalledTimes(2);
});

it("doesn't scan on reads while no settings file is changed", async () => {
  const plain = status(["a.txt"]);
  const { rerender } = renderHook(({ reads }) => useEngines("/repo", "abc", plain, reads), {
    initialProps: { reads: 1 },
  });
  rerender({ reads: 2 });
  expect(engineProjects).toHaveBeenCalledTimes(1);
});

it("doesn't offer a companion worked out for other staged files", async () => {
  const { result, rerender } = renderHook(({ s }) => useEngines("/repo", "abc", s, 0), {
    initialProps: { s: status(["a.gd"]) },
  });
  await act(async () => scans[0]([godot]));
  const meta: MissingMeta = { file: "a.gd", meta: "a.gd.uid", problem: "notStaged" };
  await act(async () => checks[0]([meta]));
  expect(result.current.missing).toEqual([meta]);
  rerender({ s: status(["b.gd"]) });
  expect(result.current.missing).toEqual([]);
});
