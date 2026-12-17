import { expect, it } from "vitest";
import type { Comparison } from "../types";
import { followRange } from "./range";

const result = {
  from: "b2",
  to: "h2",
  files: [{ path: "new.txt", oldPath: "old.txt", status: "renamed" }],
} as Comparison;

it("keeps an open file up with the branches it's compared on", () => {
  const open = { kind: "range" as const, from: "b1", to: "h1", file: "new.txt", oldFile: null };
  expect(followRange(open, result)).toEqual({ ...open, from: "b2", to: "h2", oldFile: "old.txt" });
  expect(followRange({ ...open, file: "gone.txt" }, result)).toBeNull();
});

it("leaves anything else that's open alone", () => {
  const same = { kind: "range" as const, from: "b2", to: "h2", file: "gone.txt", oldFile: null };
  expect(followRange(same, result)).toBe(same);
  const commit = { kind: "commit" as const, id: "c1", file: "new.txt", oldFile: null };
  expect(followRange(commit, result)).toBe(commit);
});
