import { renderHook } from "@testing-library/react";
import { expect, it } from "vitest";
import type { RepoSnapshot } from "./types";
import { useCi } from "./useCi";

const repo = (url: string) =>
  ({
    path: "/repo",
    refs: [],
    commits: [],
    remotes: [{ name: "origin", url, pushUrl: null }],
  }) as unknown as RepoSnapshot;

it("forgets what it knew when a remote changes, and only then", () => {
  const { result, rerender } = renderHook(({ repo }) => useCi(repo, false, new Map()), {
    initialProps: { repo: repo("https://github.com/a/b") },
  });
  const first = result.current;
  rerender({ repo: repo("https://github.com/a/b") });
  expect(result.current).toBe(first);
  rerender({ repo: repo("https://github.com/a/c") });
  expect(result.current).not.toBe(first);
});
