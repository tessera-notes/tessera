import { describe, expect, it } from "vitest";
import { checkForUpdate, compareVersions } from "../src/updates";

describe("compareVersions", () => {
  it("compares numbers, not text", () => {
    expect(compareVersions("0.10.0", "0.9.0")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
    expect(compareVersions("0.1.0", "0.1.1")).toBeLessThan(0);
  });
  it("puts a pre-release before its release", () => {
    expect(compareVersions("0.1.0-rc.1", "0.1.0")).toBeLessThan(0);
    expect(compareVersions("0.1.0-rc.2", "0.1.0-rc.10")).toBeLessThan(0);
  });
});

const reply = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status });

describe("checkForUpdate", () => {
  const latest = { tag_name: "v0.2.0", html_url: "https://github.com/tessera-notes/tessera/releases/tag/v0.2.0", draft: false, prerelease: false };
  it("returns the newer release", async () => {
    expect(await checkForUpdate(reply(200, latest), "0.1.0")).toEqual({ version: "0.2.0", url: latest.html_url });
  });
  it("returns null when up to date or ahead", async () => {
    expect(await checkForUpdate(reply(200, latest), "0.2.0")).toBeNull();
    expect(await checkForUpdate(reply(200, latest), "0.3.0")).toBeNull();
  });
  it("ignores drafts, pre-releases and tags that are not versions", async () => {
    expect(await checkForUpdate(reply(200, { ...latest, draft: true }), "0.1.0")).toBeNull();
    expect(await checkForUpdate(reply(200, { ...latest, prerelease: true }), "0.1.0")).toBeNull();
    expect(await checkForUpdate(reply(200, { ...latest, tag_name: "nightly" }), "0.1.0")).toBeNull();
  });
  it("never throws: network errors, bad status and bad JSON give null", async () => {
    expect(await checkForUpdate(async () => { throw new Error("offline"); }, "0.1.0")).toBeNull();
    expect(await checkForUpdate(reply(403, { message: "rate limited" }), "0.1.0")).toBeNull();
    expect(await checkForUpdate(async () => new Response("<html>", { status: 200 }), "0.1.0")).toBeNull();
  });
  it("only links to GitHub release pages", async () => {
    expect(await checkForUpdate(reply(200, { ...latest, html_url: "https://evil.example/x" }), "0.1.0")).toBeNull();
  });
  it("gives up after its timeout on a network that never answers", async () => {
    const hang = (_u: string, init?: RequestInit) =>
      new Promise<Response>((_ok, fail) => init?.signal?.addEventListener("abort", () => fail(new Error("aborted"))));
    const started = Date.now();
    expect(await checkForUpdate(hang, "0.1.0", undefined, 50)).toBeNull();
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
