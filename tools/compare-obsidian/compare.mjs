// Opens the sample vault in Obsidian and in Tessera, captures the same
// screens, measures matching elements, and writes paired screenshots and a
// report of the differences to out/. Needs Obsidian installed; Tessera must
// be built first (`pnpm compare:obsidian` does both).
//
// Usage: node tools/compare-obsidian/compare.mjs [screen ...]
//   COMPARE_THEME=<name>  use the community theme in out/themes/<name> (theme.css, manifest.json)
//   COMPARE_MODE=light    compare in light mode

import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { PHONE_SCREENS, SCREENS } from "./pairs.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const DESKTOP = path.join(ROOT, "apps/desktop");
const OBSIDIAN_ASAR = "/usr/lib/obsidian/app.asar";
const OBSIDIAN_ELECTRON = "/usr/bin/electron43";
const OUT = path.join(HERE, "out");
// COMPARE_DEVICE=phone: Obsidian's phone mode (app.emulateMobile) against
// Tessera's floating style (TESSERA_EMULATE_MOBILE=floating: Obsidian's desktop
// phone mode has no native interface), at the emulator's size in CSS pixels.
const PHONE = process.env["COMPARE_DEVICE"] === "phone";
const SIZE = PHONE ? { width: 412, height: 915 } : { width: 1280, height: 800 };
const THEME = process.env["COMPARE_THEME"] ?? "";
const MODE = process.env["COMPARE_MODE"] === "light" ? "light" : "dark";

const desktopRequire = createRequire(path.join(DESKTOP, "package.json"));
const { _electron: electron } = desktopRequire("playwright");

if (!fs.existsSync(OBSIDIAN_ASAR) || !fs.existsSync(OBSIDIAN_ELECTRON)) {
  console.log("Obsidian not found, skipping");
  process.exit(0);
}

const wanted = process.argv.slice(2);
const screens = (PHONE ? PHONE_SCREENS : SCREENS).filter((s) => wanted.length === 0 || wanted.includes(s.name));
fs.mkdirSync(OUT, { recursive: true });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tessera-compare-"));

const PROPS = [
  "fontFamily", "fontSize", "fontWeight", "lineHeight", "color", "backgroundColor",
  "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
  "marginTop", "marginRight", "marginBottom", "marginLeft",
  "borderTopWidth", "borderTopColor", "borderLeftWidth", "borderLeftColor", "borderRadius", "boxShadow", "opacity",
];

/** A fresh copy of the sample vault, with the theme and mode asked for. */
function vaultCopy(name) {
  const dir = path.join(tmp, name);
  fs.cpSync(path.join(HERE, "sample-vault"), dir, { recursive: true });
  const appearance = { theme: MODE === "light" ? "moonstone" : "obsidian" };
  if (THEME) {
    fs.cpSync(path.join(OUT, "themes", THEME), path.join(dir, ".obsidian", "themes", THEME), { recursive: true });
    appearance.cssTheme = THEME;
  }
  fs.writeFileSync(path.join(dir, ".obsidian", "appearance.json"), JSON.stringify(appearance));
  return dir;
}

async function launch(app, screen) {
  if (app === "obsidian") {
    const config = path.join(tmp, `obs-config-${screen.name}`);
    fs.mkdirSync(path.join(config, "obsidian"), { recursive: true });
    const vaults = screen.noVault ? {} : { cmp: { path: vaultCopy(`obs-${screen.name}`), ts: 1, open: true } };
    fs.writeFileSync(path.join(config, "obsidian", "obsidian.json"), JSON.stringify({ vaults }));
    const a = await electron.launch({
      executablePath: OBSIDIAN_ELECTRON,
      args: [OBSIDIAN_ASAR, `--user-data-dir=${path.join(config, "obsidian")}`],
      env: { ...process.env, XDG_CONFIG_HOME: config },
    });
    let page = await a.firstWindow();
    await page.waitForTimeout(4000);
    if (!screen.noVault) for (const p of a.windows()) if ((await p.title()).includes(" - ")) page = p;
    return { a, page };
  }
  const env = { ...process.env, TESSERA_USER_DATA: fs.mkdtempSync(path.join(tmp, "tud-")), TESSERA_DOCUMENTS: fs.mkdtempSync(path.join(tmp, "tdocs-")) };
  if (PHONE) env.TESSERA_EMULATE_MOBILE = "floating";
  if (screen.noVault) delete env.TESSERA_OPEN_VAULT;
  else env.TESSERA_OPEN_VAULT = vaultCopy(`tes-${screen.name}`);
  const a = await electron.launch({ args: [DESKTOP], executablePath: desktopRequire("electron"), env });
  const page = await a.firstWindow();
  await page.waitForSelector(screen.noVault ? ".start-page" : ".workspace", { state: "attached" });
  return { a, page };
}

async function measure(page, selector, opts = {}) {
  if (!selector) return null;
  const loc = page.locator(selector).first();
  if ((await loc.count()) === 0 || !(await loc.isVisible().catch(() => false))) return null;
  if (opts.hover) await loc.hover().catch(() => {});
  if (opts.focus) await loc.focus().catch(() => {});
  if (opts.hover || opts.focus) await page.waitForTimeout(250);
  return loc.evaluate((el, props) => {
    // Colours in one form (rgba from a drawn pixel), whatever syntax the app used.
    const ctx = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true });
    const rgba = (c) => {
      if (!c || c === "transparent" || c === "rgba(0, 0, 0, 0)") return "rgba(0, 0, 0, 0)";
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = "rgba(0, 0, 0, 0)";
      ctx.fillStyle = c;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
      return `rgba(${r}, ${g}, ${b}, ${Math.round((a / 255) * 100) / 100})`;
    };
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const out = { x: r.x, y: r.y, width: r.width, height: r.height };
    for (const p of props) out[p] = /color$/i.test(p) ? rgba(cs[p]) : cs[p];
    return out;
  }, PROPS);
}

async function capture(app, screen) {
  const launched = await launch(app, screen);
  const a = launched.a;
  let page = launched.page;
  try {
    await page.setViewportSize(SIZE);
    await page.emulateMedia({ colorScheme: MODE });
    await page.waitForTimeout(500);
    if (PHONE && app === "obsidian") {
      await page.evaluate(() => window.app.emulateMobile(true));
      await page.waitForTimeout(2500);
    }
    const other = screen.setup ? await screen.setup(page, app, a) : null;
    if (other) {
      page = other;
      await page.emulateMedia({ colorScheme: MODE });
    }
    await page.waitForTimeout(400);
    // Pointer off every element before the screenshot.
    await page.mouse.move(SIZE.width - 2, SIZE.height / 2);
    await page.screenshot({ path: path.join(OUT, `${prefix}${screen.name}-${app}.png`) });
    const results = {};
    for (const [label, obs, tes, opts] of screen.pairs) {
      results[label] = await measure(page, app === "obsidian" ? obs : tes, opts).catch((e) => ({ error: String(e.message ?? e) }));
    }
    return results;
  } finally {
    await a.close().catch(() => {});
  }
}

// ----- comparing -----

const px = (v) => (typeof v === "number" ? v : /^-?[\d.]+px$/.test(v ?? "") ? parseFloat(v) : null);

/** Hue of an rgb() colour, or null. */
function hue(c) {
  const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(c ?? "");
  if (!m) return null;
  const [r, g, b] = m.slice(1, 4).map((n) => Number(n) / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max - min < 0.15) return null; // grey: no meaningful hue
  let h;
  if (max === r) h = ((g - b) / (max - min)) % 6;
  else if (max === g) h = (b - r) / (max - min) + 2;
  else h = (r - g) / (max - min) + 4;
  return (h * 60 + 360) % 360;
}

/** Obsidian's purple against Tessera's teal: the accent, not a difference. */
const isAccentPair = (o, t) => {
  const ho = hue(o);
  const ht = hue(t);
  return ho !== null && ht !== null && ho >= 240 && ho <= 290 && ht >= 150 && ht <= 200;
};

/** Obsidian keeps empty slots ("??") for user-chosen fonts at the front of its stacks. */
const norm = (k, v) => (k === "fontFamily" && typeof v === "string" ? v.replace(/"\?\?",\s*/g, "") : v);

/** Two rgba() colours within 3 per channel and 0.02 alpha. */
function closeColors(a, b) {
  const pa = /rgba\((\d+), (\d+), (\d+), ([\d.]+)\)/.exec(a);
  const pb = /rgba\((\d+), (\d+), (\d+), ([\d.]+)\)/.exec(b);
  if (!pa || !pb) return false;
  if (Number(pa[4]) === 0 && Number(pb[4]) === 0) return true;
  return [1, 2, 3].every((i) => Math.abs(Number(pa[i]) - Number(pb[i])) <= 3) && Math.abs(Number(pa[4]) - Number(pb[4])) <= 0.02;
}

function diff(o, t) {
  const out = [];
  for (const k of Object.keys(o)) {
    if (k === "error") continue;
    const a = norm(k, o[k]);
    const b = norm(k, t[k]);
    const na = px(a);
    const nb = px(b);
    if (na !== null && nb !== null) {
      if (Math.abs(na - nb) > 1) out.push([k, a, b]);
    } else if (a !== b) {
      if (/color$/i.test(k) && (isAccentPair(a, b) || closeColors(a, b))) continue;
      out.push([k, a, b]);
    }
  }
  return out;
}

const fmt = (v) => (typeof v === "number" ? Math.round(v * 10) / 10 : String(v).replace(/\|/g, "\\|"));

const prefix = `${PHONE ? "phone-" : ""}${THEME ? `${THEME}-` : ""}${MODE === "light" ? "light-" : ""}`;
const report = ["# Obsidian comparison report", "", `Window ${SIZE.width}x${SIZE.height}, ${MODE}${THEME ? `, theme ${THEME}` : ""}. Differences above 1 px and colour differences other than the accent.`, ""];
let total = 0;
for (const screen of screens) {
  process.stdout.write(`${screen.name}: obsidian`);
  const o = await capture("obsidian", screen);
  process.stdout.write(", tessera");
  const t = await capture("tessera", screen);
  process.stdout.write("\n");
  report.push(`## ${screen.name}`, "", `![obsidian](${prefix}${screen.name}-obsidian.png) ![tessera](${prefix}${screen.name}-tessera.png)`, "");
  let clean = true;
  for (const [label] of screen.pairs) {
    const a = o[label];
    const b = t[label];
    if (!a && !b) {
      report.push(`- **${label}**: not found in either app`);
      continue;
    }
    if (!a || !b || a.error || b.error) {
      const present = a && !a.error ? ["Obsidian", a] : b && !b.error ? ["Tessera", b] : null;
      const box = present
        ? ` (${present[0]}: x ${fmt(present[1].x)}, y ${fmt(present[1].y)}, ${fmt(present[1].width)}x${fmt(present[1].height)}, padding ${present[1].paddingTop} ${present[1].paddingRight} ${present[1].paddingBottom} ${present[1].paddingLeft}, color ${present[1].color}, background ${present[1].backgroundColor})`
        : "";
      report.push(`- **${label}**: ${!a ? "missing in Obsidian" : a.error ? `Obsidian error: ${a.error}` : ""}${!b ? "missing in Tessera" : b.error ? `Tessera error: ${b.error}` : ""}${box}`);
      clean = false;
      total++;
      continue;
    }
    const d = diff(a, b);
    if (d.length) {
      clean = false;
      total += d.length;
      report.push(`- **${label}**`);
      for (const [k, x, y] of d) report.push(`  - ${k}: Obsidian ${fmt(x)}, Tessera ${fmt(y)}`);
    }
  }
  if (clean) report.push("- clean");
  report.push("");
}
report.splice(3, 0, `Total differences: ${total}`, "");
fs.writeFileSync(path.join(OUT, `${prefix}report.md`), report.join("\n"));
fs.writeFileSync(path.join(OUT, `${prefix}summary.txt`), `${total}\n`);
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`report: ${path.join(OUT, `${prefix}report.md`)} (${total} differences)`);
