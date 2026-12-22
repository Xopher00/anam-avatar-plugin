import { existsSync, readFileSync, writeFileSync } from "node:fs";

// `openclaw plugins build` regenerates the manifest and drops the
// authored configSchema on some host versions; restore it so the
// packed manifest accepts supplyUrl/personas, then verify outputs.
const CONFIG_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    supplyUrl: { type: "string", format: "uri" },
    personas: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          id: { type: "string" },
          label: { type: "string" },
          agentId: { type: "string" },
        },
        required: ["id", "label", "agentId"],
      },
    },
  },
};

const manifest = JSON.parse(readFileSync("openclaw.plugin.json", "utf8"));
manifest.configSchema = CONFIG_SCHEMA;
writeFileSync("openclaw.plugin.json", JSON.stringify(manifest, null, 2) + "\n");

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
