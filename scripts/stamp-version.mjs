import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

// Every built package carries the commit it was built from, so a new
// commit always installs as a new version and the call page never pairs
// with a leftover frame. The version in the repo is only the base.
function commit() {
  if (/^[0-9a-f]{40}$/.test(process.env.GITHUB_SHA ?? "")) return process.env.GITHUB_SHA;
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

const sha = commit();
if (!sha) {
  console.log("stamp-version: no commit known, keeping the repo version");
  process.exit(0);
}

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const base = pkg.version.match(/^\d+\.\d+\.\d+/)?.[0];
if (!base) throw new Error(`stamp-version: cannot read a base version from ${pkg.version}`);
const version = `${base}-${sha.slice(0, 7)}`;

pkg.version = version;
writeFileSync("package.json", JSON.stringify(pkg, null, 2) + "\n");

const manifest = JSON.parse(readFileSync("openclaw.plugin.json", "utf8"));
manifest.version = version;
writeFileSync("openclaw.plugin.json", JSON.stringify(manifest, null, 2) + "\n");

const source = readFileSync("src/version.ts", "utf8");
writeFileSync("src/version.ts", source.replace(/VERSION = "[^"]*"/, `VERSION = "${version}"`));

console.log(`stamp-version: ${version}`);
