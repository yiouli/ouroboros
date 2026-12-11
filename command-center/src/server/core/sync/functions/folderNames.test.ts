import { describe, expect, it } from "vitest";
import { encodeFolder, fits } from "./folderNames.ts";

describe("encodeFolder", () => {
  it("replaces every character that isn't a letter or digit with a dash, as Claude Code does", () => {
    expect(encodeFolder("/home/u/.pt/x")).toBe("-home-u--pt-x");
    expect(encodeFolder("/home/yol/repo/pixie-swe")).toBe("-home-yol-repo-pixie-swe");
    expect(encodeFolder("/tmp/a_b c")).toBe("-tmp-a-b-c");
  });
});

describe("fits", () => {
  const roots = ["/r/app", "/r/app-wt"].map(encodeFolder);

  it("keeps a root's own folder and its subfolders' folders", () => {
    expect(fits("-r-app", roots)).toBe(true);
    expect(fits("-r-app-web", roots)).toBe(true);
    expect(fits("-r-app-wt-types", roots)).toBe(true);
  });

  it("drops a folder whose name only shares a prefix without the dash", () => {
    expect(fits("-r-apples", roots)).toBe(false);
    expect(fits("-r-ap", roots)).toBe(false);
    expect(fits("-other", roots)).toBe(false);
  });

  it("keeps nothing with no roots", () => {
    expect(fits("-r-app", [])).toBe(false);
  });
});
