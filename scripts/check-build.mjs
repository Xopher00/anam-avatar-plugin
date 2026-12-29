import { existsSync, readFileSync } from "node:fs";

const manifest = JSON.parse(readFileSync("openclaw.plugin.json", "utf8"));

if (!manifest.configSchema?.properties?.supplyUrl) {
  console.error("the gateway would refuse its settings, not in the manifest: supplyUrl");
  process.exit(1);
}

const required = [
  "dist/index.js",
  "dist/call/main.js",
  "dist/call/main.css",
  manifest.controlUi?.entry,
  ...(manifest.controlUi?.styles ?? []),
].filter(Boolean);
const missing = required.filter((path) => !existsSync(path));
if (missing.length) {
  console.error(`build incomplete, missing: ${missing.join(", ")}`);
  process.exit(1);
}
console.log(`build complete: ${required.join(", ")}`);
