// Android emulator helper for the phone comparison. Only ever talks to the
// emulator (emulator-5554), never a real phone.
//
//   node tools/compare-obsidian/emulator.mjs push               copy the sample vault to Documents/Sample vault
//   node tools/compare-obsidian/emulator.mjs open obsidian|tessera
//   node tools/compare-obsidian/emulator.mjs shot <name>       save out/phone-<name>-device.png
//
// Obsidian's Android app can only be steered by taps, so reaching a screen is
// done by hand (or adb input) between "open" and "shot".

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, "out");
const DEVICE = "emulator-5554";
const PACKAGES = { obsidian: "md.obsidian", tessera: "io.github.tesseranotes.app" };

const adb = (...args) => execFileSync("adb", ["-s", DEVICE, ...args], { maxBuffer: 64 * 1024 * 1024 });

const [cmd, arg] = process.argv.slice(2);
if (!execFileSync("adb", ["devices"]).toString().includes(DEVICE)) {
  console.log(`${DEVICE} is not running`);
  process.exit(1);
}
if (cmd === "push") {
  adb("shell", "rm", "-rf", "/sdcard/Documents/Sample vault");
  adb("push", path.join(HERE, "sample-vault"), "/sdcard/Documents/Sample vault");
  console.log("pushed to /sdcard/Documents/Sample vault");
} else if (cmd === "open" && PACKAGES[arg]) {
  adb("shell", "monkey", "-p", PACKAGES[arg], "-c", "android.intent.category.LAUNCHER", "1");
} else if (cmd === "shot" && arg) {
  fs.mkdirSync(OUT, { recursive: true });
  const file = path.join(OUT, `phone-${arg}-device.png`);
  fs.writeFileSync(file, adb("exec-out", "screencap", "-p"));
  console.log(file);
} else {
  console.log("usage: emulator.mjs push | open obsidian|tessera | shot <name>");
  process.exit(1);
}
