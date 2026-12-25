import { beforeEach, describe, expect, it } from "vitest";
import { savedTabs, saveTabs } from "./tabs";

beforeEach(() => localStorage.clear());

describe("saved tabs", () => {
  it("round-trips", () => {
    saveTabs({ paths: ["/a", "/b"], active: 1 });
    expect(savedTabs()).toEqual({ paths: ["/a", "/b"], active: 1 });
  });

  it("keeps the Folders tab's place, even as the only one", () => {
    saveTabs({ paths: ["/a"], active: 1, folders: 1 });
    expect(savedTabs()).toEqual({ paths: ["/a"], active: 1, folders: 1 });
    saveTabs({ paths: [], active: 5, folders: 5 });
    expect(savedTabs()).toEqual({ paths: [], active: 0, folders: 0 });
  });

  it("starts empty when nothing or nonsense was saved", () => {
    expect(savedTabs()).toEqual({ paths: [], active: 0 });
    localStorage.setItem("nachogit.openTabs", "{not json");
    expect(savedTabs()).toEqual({ paths: [], active: 0 });
    localStorage.setItem("nachogit.openTabs", JSON.stringify({ paths: ["/a", 3, null], active: 9 }));
    expect(savedTabs()).toEqual({ paths: ["/a"], active: 0 });
  });
});
