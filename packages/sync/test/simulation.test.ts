// Randomised convergence test (design 11): devices edit, rename and delete
// while going offline and online; at the end every device must be identical
// and no appended text may be lost, except text in a file its device deleted.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SyncAccount } from "../src/account";
import { SyncApi } from "../src/api";
import { createRemote, device, joinRemote, newUser, snapshot, type Device } from "./helpers/devices";
import { startServer, type TestServer } from "./helpers/server";

let server: TestServer;
beforeAll(async () => {
  server = await startServer();
  await SyncAccount.signUp(new SyncApi(server.url), "admin@example.com", "admin pw", server.setupCode, { name: "x", platform: "test" });
});
afterAll(() => server.stop());

function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 0x100000000;
  };
}

interface SimDevice extends Device {
  online: boolean;
}

async function runSeed(seed: number) {
  const rand = rng(seed);
  const pick = <T>(xs: T[]): T => xs[Math.floor(rand() * xs.length)]!;
  const user = await newUser(server);
  const devices: SimDevice[] = [];
  for (const name of ["Laptop", "Phone", "Tablet"]) {
    const d = { online: true } as SimDevice;
    const gate: typeof fetch = async (input, init) => {
      if (!d.online) throw new TypeError("offline");
      return fetch(input, init);
    };
    Object.assign(d, await device(server, user, name, name === "Laptop" ? { "start.md": "start\n" } : {}, gate));
    devices.push(d);
  }
  const vaultId = await createRemote(devices[0]!);
  await joinRemote(devices[1]!, vaultId);
  await joinRemote(devices[2]!, vaultId);

  const tokens: string[] = [];
  const knowinglyDeleted = new Set<string>();
  let counter = 0;
  const trace = process.env.SIM_TRACE === String(seed) ? (...a: unknown[]) => console.log(...a) : () => {};
  for (const d of devices) d.engine!.on("activity", (x) => trace(`  ${d.name} ${JSON.stringify(x)}`));
  const mdFiles = (d: Device) => d.vault.getMarkdownFiles();

  try {
    for (let round = 0; round < 40; round++) {
      const d = pick(devices);
      const action = rand();
      const files = mdFiles(d);
      if (action < 0.2) {
        const p = `${pick(["", "notes/", "notes/deep/"])}file${seed}-${counter++}.md`;
        if (!d.vault.getAbstractFileByPath(p)) await d.vault.create(p, "");
        trace(`${d.name} create ${p}`);
      } else if (action < 0.55 && files.length) {
        const f = pick(files);
        const token = `token-${seed}-${counter++}`;
        tokens.push(token);
        await d.vault.modify(f, (await d.vault.read(f)) + token + "\n");
        trace(`${d.name} append ${token} to ${f.path}`);
      } else if (action < 0.7 && files.length) {
        const f = pick(files);
        const to = `${pick(["", "notes/", "moved/"])}renamed${seed}-${counter++}.md`;
        trace(`${d.name} rename ${f.path} -> ${to}`);
        if (!d.vault.getAbstractFileByPath(to)) await d.vault.rename(f, to);
      } else if (action < 0.8 && files.length) {
        const f = pick(files);
        for (const t of (await d.vault.read(f)).split("\n")) if (t.startsWith("token-")) knowinglyDeleted.add(t);
        trace(`${d.name} delete ${f.path}`);
        await d.vault.delete(f);
      } else if (action < 0.9) {
        d.online = !d.online;
        trace(`${d.name} online=${d.online}`);
      }
      for (const x of devices) {
        if (x.online && rand() < 0.5) {
          trace(`${x.name} sync`);
          await x.engine!.syncNow();
        }
      }
    }
    for (const d of devices) d.online = true;
    for (let i = 0; i < 4; i++) for (const d of devices) await d.engine!.syncNow();

    const snaps = await Promise.all(devices.map((d) => snapshot(d.adapter)));
    expect(snaps[1], `seed ${seed}: phone differs`).toEqual(snaps[0]);
    expect(snaps[2], `seed ${seed}: tablet differs`).toEqual(snaps[0]);
    const all = Object.values(snaps[0]!).join("\n");
    const lost = tokens.filter((t) => !knowinglyDeleted.has(t) && !all.includes(t));
    expect(lost, `seed ${seed}: lost text`).toEqual([]);
    for (const d of devices) expect(d.engine!.rejected, `seed ${seed}: rejected changes`).toEqual([]);
  } finally {
    for (const d of devices) await d.engine?.stop();
  }
}

describe("convergence simulation", () => {
  const seeds = Number(process.env.SIM_SEEDS ?? 20);
  for (let seed = 1; seed <= seeds; seed++) {
    it(`random offline edits converge without losing text (seed ${seed})`, () => runSeed(seed), 120_000);
  }
});
