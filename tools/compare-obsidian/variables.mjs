// Compares the values of the CSS variables Tessera's theme defines with the
// values the same variables have in Obsidian, in dark and light mode. Writes
// out/variables.md. Only computed values are read; no stylesheet is copied.
//
// Usage: node tools/compare-obsidian/variables.mjs

import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const DESKTOP = path.join(ROOT, "apps/desktop");
const desktopRequire = createRequire(path.join(DESKTOP, "package.json"));
const { _electron: electron } = desktopRequire("playwright");
const OUT = path.join(HERE, "out");
fs.mkdirSync(OUT, { recursive: true });
if (!fs.existsSync("/usr/lib/obsidian/app.asar")) {
  console.log("Obsidian not found, skipping");
  process.exit(0);
}

const css = fs.readFileSync(path.join(ROOT, "packages/ui/src/styles/variables.css"), "utf8");
const names = [...new Set([...css.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]))];
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tessera-vars-"));

/** Values of `names` on body, in dark then light. */
async function read(page) {
  return page.evaluate((names) => {
    const get = () => Object.fromEntries(names.map((n) => [n, getComputedStyle(document.body).getPropertyValue(n).trim()]));
    const b = document.body.classList;
    b.add("theme-dark");
    b.remove("theme-light");
    const dark = get();
    b.add("theme-light");
    b.remove("theme-dark");
    const light = get();
    b.add("theme-dark");
    b.remove("theme-light");
    return { dark, light };
  }, names);
}

const vault = path.join(tmp, "vault");
fs.cpSync(path.join(HERE, "sample-vault"), vault, { recursive: true });
const config = path.join(tmp, "config");
fs.mkdirSync(path.join(config, "obsidian"), { recursive: true });
fs.writeFileSync(path.join(config, "obsidian", "obsidian.json"), JSON.stringify({ vaults: { v: { path: vault, ts: 1, open: true } } }));
let a = await electron.launch({ executablePath: "/usr/bin/electron43", args: ["/usr/lib/obsidian/app.asar", `--user-data-dir=${path.join(config, "obsidian")}`], env: { ...process.env, XDG_CONFIG_HOME: config } });
let page = await a.firstWindow();
await page.waitForTimeout(4000);
for (const p of a.windows()) if ((await p.title()).includes(" - ")) page = p;
// COMPARE_DEVICE=phone: Obsidian's phone mode, which changes some values.
const PHONE = process.env["COMPARE_DEVICE"] === "phone";
if (PHONE) {
  await page.setViewportSize({ width: 412, height: 915 });
  await page.evaluate(() => window.app.emulateMobile(true));
  await page.waitForTimeout(2500);
}
const obs = await read(page);
await a.close();

const tvault = path.join(tmp, "tvault");
fs.cpSync(path.join(HERE, "sample-vault"), tvault, { recursive: true });
a = await electron.launch({ args: [DESKTOP], executablePath: desktopRequire("electron"), env: { ...process.env, TESSERA_OPEN_VAULT: tvault, TESSERA_USER_DATA: fs.mkdtempSync(path.join(tmp, "ud-")), ...(PHONE ? { TESSERA_EMULATE_MOBILE: "floating" } : {}) } });
page = await a.firstWindow();
if (PHONE) await page.setViewportSize({ width: 412, height: 915 });
await page.waitForSelector(".workspace", { state: "attached" });
const tes = await read(page);
await a.close();

const lines = ["# CSS variables: Obsidian and Tessera", "", "| variable | mode | Obsidian | Tessera |", "| --- | --- | --- | --- |"];
let n = 0;
for (const mode of ["dark", "light"]) {
  for (const name of names) {
    const o = obs[mode][name];
    const t = tes[mode][name];
    if (o !== t) {
      n++;
      lines.push(`| \`${name}\` | ${mode} | ${o || "(unset)"} | ${t || "(unset)"} |`);
    }
  }
}
lines.splice(2, 0, `${n} differences over ${names.length} variables.`, "");
const pre = PHONE ? "phone-" : "";
fs.writeFileSync(path.join(OUT, `${pre}variables.md`), lines.join("\n") + "\n");
fs.writeFileSync(path.join(OUT, `${pre}obsidian-variables.json`), JSON.stringify(obs, null, 1));
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`variables: ${path.join(OUT, `${pre}variables.md`)} (${n} differences)`);
