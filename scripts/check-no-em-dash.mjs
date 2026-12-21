// Fails if any tracked or new text file contains an em dash (U+2014).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const dash = String.fromCharCode(0x2014);
const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
  encoding: "utf8",
})
  .split("\n")
  .filter(Boolean);

const hits = [];
for (const file of files) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    continue;
  }
  text.split("\n").forEach((line, i) => {
    if (line.includes(dash)) hits.push(`${file}:${i + 1}`);
  });
}

if (hits.length > 0) {
  console.error("Em dashes found:\n" + hits.join("\n"));
  process.exit(1);
}
