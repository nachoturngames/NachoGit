import { describe, expect, it } from "vitest";
import { imageType } from "./images";

describe("imageType", () => {
  it("knows images by their extension", () => {
    expect(imageType("art/Logo.PNG")).toBe("image/png");
    expect(imageType("photo.final.jpeg")).toBe("image/jpeg");
    expect(imageType("icon.svg")).toBe("image/svg+xml");
  });

  it("leaves other files alone", () => {
    for (const path of ["a.psd", "png", ".png", "dir.png/readme", "a.constructor", ""]) {
      expect(imageType(path)).toBeNull();
    }
  });
});
