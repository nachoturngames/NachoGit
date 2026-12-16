import { beforeEach, describe, expect, it } from "vitest";
import type { RepoSnapshot } from "../types";
import { commandsKey, forgetRunCommands, removeRunCommand, runCommands, saveRunCommand } from "./runCommands";

const web = { id: "1", name: "web", command: "pnpm dev" };
const api = { id: "2", name: "api", command: "cargo run" };

beforeEach(() => {
  localStorage.clear();
  forgetRunCommands();
});

describe("run commands", () => {
  it("are kept for each repository, across restarts", () => {
    saveRunCommand("/code/a", web);
    saveRunCommand("/code/a", api);
    saveRunCommand("/code/b", api);
    forgetRunCommands();
    expect(runCommands("/code/a")).toEqual([web, api]);
    expect(runCommands("/code/b")).toEqual([api]);
    expect(runCommands("/code/c")).toEqual([]);
    expect(runCommands(null)).toEqual([]);
  });

  it("change in place and can be removed", () => {
    saveRunCommand("/code/a", web);
    saveRunCommand("/code/a", api);
    saveRunCommand("/code/a", { ...web, command: "pnpm dev --host" });
    expect(runCommands("/code/a").map((c) => c.command)).toEqual(["pnpm dev --host", "cargo run"]);
    removeRunCommand("/code/a", "1");
    removeRunCommand("/code/a", "2");
    forgetRunCommands();
    expect(runCommands("/code/a")).toEqual([]);
    expect(localStorage.getItem("nachogit.runCommands")).toBe("{}");
  });

  it("survive settings that can't be read", () => {
    localStorage.setItem("nachogit.runCommands", "{oops");
    expect(runCommands("/code/a")).toEqual([]);
    forgetRunCommands();
    localStorage.setItem("nachogit.runCommands", JSON.stringify({ "/code/a": [web, { id: 3 }, null], "/code/b": 1 }));
    expect(runCommands("/code/a")).toEqual([web]);
    expect(runCommands("/code/b")).toEqual([]);
  });

  it("are shared by a repository's worktrees", () => {
    const worktrees = [
      { path: "/code/a", main: true },
      { path: "/code/a-fix", main: false },
    ];
    expect(commandsKey({ path: "/code/a-fix", worktrees } as RepoSnapshot)).toBe("/code/a");
    expect(commandsKey({ path: "/code/a", worktrees: [] as RepoSnapshot["worktrees"] } as RepoSnapshot)).toBe(
      "/code/a",
    );
  });
});
