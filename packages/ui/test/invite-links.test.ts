import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { launchLinkPair } from "../src/sync/invite-links";

const A = "tessera://invite?server=x&id=a";
const B = "tessera://invite?server=x&id=b";

let got: string[];
beforeEach(() => {
  got = [];
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

test("the launch link reported twice at a cold start is shown once, in either order", () => {
  const p = launchLinkPair((u) => got.push(u));
  p.launch(A);
  p.open(A);
  expect(got).toEqual([A]);

  const q = launchLinkPair((u) => got.push(u));
  q.open(B);
  q.launch(B);
  expect(got).toEqual([A, B]);
});

test("the same link opened again later is shown again", () => {
  const p = launchLinkPair((u) => got.push(u));
  p.launch(A);
  p.open(A);
  p.open(A);
  p.open(A);
  expect(got).toEqual([A, A, A]);
});

test("only the first open is paired with the launch link", () => {
  const p = launchLinkPair((u) => got.push(u));
  p.launch(A);
  p.open(B);
  p.open(A);
  expect(got).toEqual([A, B, A]);
});

test("no launch link: every open is shown", () => {
  const p = launchLinkPair((u) => got.push(u));
  p.launch(undefined);
  p.open(A);
  p.open(A);
  expect(got).toEqual([A, A]);
});

test("a twin that does not come soon is not waited for", () => {
  const p = launchLinkPair((u) => got.push(u));
  p.launch(A);
  vi.advanceTimersByTime(10_000);
  // Opened again by the user, well after the start.
  p.open(A);
  expect(got).toEqual([A, A]);
});

test("links that are not invites are ignored but still pair", () => {
  const p = launchLinkPair((u) => got.push(u));
  p.launch("https://example.com/");
  p.open(A);
  expect(got).toEqual([A]);
  const q = launchLinkPair((u) => got.push(u));
  q.launch(A);
  q.open("tessera://other");
  q.open(A);
  expect(got).toEqual([A, A, A]);
});
