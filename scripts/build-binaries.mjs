// Build one standalone `fibre` per system with Bun (`bun build --compile`), all from this machine, and a
// SHA256SUMS file the install scripts check against. Output: release/.
//
//   node scripts/build-binaries.mjs            every target
//   node scripts/build-binaries.mjs linux-x64  just these
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const TARGETS = {
  "linux-x64": "fibre-linux-x64",
  "linux-arm64": "fibre-linux-arm64",
  "darwin-x64": "fibre-darwin-x64",
  "darwin-arm64": "fibre-darwin-arm64",
  "windows-x64": "fibre-windows-x64.exe",
};

if (spawnSync("node", ["scripts/embed-skill.mjs"], { stdio: "inherit" }).status !== 0) process.exit(1);

const wanted = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(TARGETS);
mkdirSync("release", { recursive: true });
const sums = [];
for (const target of wanted) {
  const name = TARGETS[target];
  if (!name) throw new Error(`unknown target ${target}: one of ${Object.keys(TARGETS).join(", ")}`);
  const r = spawnSync("bun", ["build", "src/index.ts", "--compile", "--minify", `--target=bun-${target}`, `--outfile=release/${name}`], { stdio: "inherit" });
  if (r.status !== 0) process.exit(r.status ?? 1);
  sums.push(`${createHash("sha256").update(readFileSync(`release/${name}`)).digest("hex")}  ${name}`);
}
writeFileSync("release/SHA256SUMS", sums.join("\n") + "\n");
console.log(`\n${sums.length} binaries in release/`);
