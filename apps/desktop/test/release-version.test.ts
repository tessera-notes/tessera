import { readFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

// One version for a release: the desktop app, the Android app and its Gradle
// versionName and versionCode (major*10000 + minor*100 + patch) must agree.
const root = path.resolve(__dirname, "../../..");
const json = (p: string) => JSON.parse(readFileSync(path.join(root, p), "utf8")) as { version: string };
const gradle = readFileSync(path.join(root, "apps/android/android/app/build.gradle"), "utf8");

describe("release version", () => {
  const desktop = json("apps/desktop/package.json").version;
  it("is the same for the desktop and Android apps", () => {
    expect(json("apps/android/package.json").version).toBe(desktop);
    expect(gradle).toContain(`versionName "${desktop}"`);
  });
  it("gives Android a version code that grows with the version", () => {
    const [major, minor, patch] = desktop.split(/[.-]/).map(Number) as [number, number, number];
    expect(gradle).toContain(`versionCode ${major * 10000 + minor * 100 + patch}`);
  });
  it("has a changelog section", () => {
    expect(readFileSync(path.join(root, "CHANGELOG.md"), "utf8")).toContain(`## ${desktop}`);
  });
});
