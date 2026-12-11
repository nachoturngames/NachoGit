import { beforeEach, describe, expect, it, vi } from "vitest";

// recent.ts caches the list in a module variable, so each test loads a fresh copy.
async function load() {
  vi.resetModules();
  return import("./recent");
}

describe("recent repositories", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("starts empty, and ignores junk in storage", async () => {
    expect((await load()).recentRepos()).toEqual([]);
    localStorage.setItem("nachogit.recentRepos", '{"not":"a list"}');
    expect((await load()).recentRepos()).toEqual([]);
    localStorage.setItem("nachogit.recentRepos", '["/a", 3, "/b"]');
    expect((await load()).recentRepos()).toEqual(["/a", "/b"]);
    localStorage.setItem("nachogit.recentRepos", "not json");
    expect((await load()).recentRepos()).toEqual([]);
  });

  it("moves a reopened repository to the front without duplicating it", async () => {
    const { rememberRepo } = await load();
    rememberRepo("/a");
    rememberRepo("/b");
    expect(rememberRepo("/a")).toEqual(["/a", "/b"]);
    expect((await load()).recentRepos()).toEqual(["/a", "/b"]);
  });

  it("keeps the eight most recent", async () => {
    const { rememberRepo } = await load();
    for (let i = 0; i < 10; i++) rememberRepo(`/r${i}`);
    expect(rememberRepo("/last")).toEqual(["/last", "/r9", "/r8", "/r7", "/r6", "/r5", "/r4", "/r3"]);
  });

  it("forgets a repository", async () => {
    const { forgetRepo, rememberRepo } = await load();
    rememberRepo("/a");
    rememberRepo("/b");
    expect(forgetRepo("/a")).toEqual(["/b"]);
  });

  it("keeps building on its own list when storage can't be written", async () => {
    const { rememberRepo } = await load();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    rememberRepo("/a");
    expect(rememberRepo("/b")).toEqual(["/b", "/a"]);
  });
});
