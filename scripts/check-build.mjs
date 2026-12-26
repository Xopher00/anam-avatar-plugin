import { existsSync, readFileSync } from "node:fs";

const manifest = JSON.parse(readFileSync("openclaw.plugin.json", "utf8"));

const absent = ["supplyUrl", "personas"].filter((name) => !manifest.configSchema?.properties?.[name]);
if (absent.length) {
  console.error(`the gateway would refuse its settings, not in the manifest: ${absent.join(", ")}`);
  process.exit(1);
}

const required = [
  "dist/index.js",
  "dist/call-frame.js",
  manifest.controlUi?.entry,
  ...(manifest.controlUi?.styles ?? []),
].filter(Boolean);
const missing = required.filter((path) => !existsSync(path));
if (missing.length) {
  console.error(`build incomplete, missing: ${missing.join(", ")}`);
  process.exit(1);
}
console.log(`build complete: ${required.join(", ")}`);
