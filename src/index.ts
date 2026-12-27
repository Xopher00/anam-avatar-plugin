import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineFeaturePlugin } from "openclaw/plugin-sdk/feature-plugin";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { getToolPluginMetadata } from "openclaw/plugin-sdk/tool-plugin";
import { Type, type Static } from "typebox";
import { createAgentTurns, sessionKeyOf } from "./agent-turns.js";
import { formatDuration } from "./call-logic.js";
import { contract } from "./contract.js";
import { VERSION } from "./version.js";

/** `id` names the face and voice at the supply, `agentId` the OpenClaw agent that answers. */
const Persona = Type.Object(
  { id: Type.String(), label: Type.String(), agentId: Type.String() },
  { additionalProperties: false },
);
const PluginConfig = Type.Object(
  { supplyUrl: Type.Optional(Type.String({ format: "uri" })), personas: Type.Optional(Type.Array(Persona)) },
  { additionalProperties: false },
);
type Persona = Static<typeof Persona>;
type PluginConfig = Static<typeof PluginConfig>;
// One entry: placeholders that all answer as main are worse than no picker.
const DEFAULT_PERSONAS: Persona[] = [{ id: "main", label: "the persona", agentId: "main" }];

const CALL_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>Anam call</title></head>
<body style="margin:0;font-family:system-ui">
<script src="/plugins/anam-avatar/call/bundle.js?v=${VERSION}"></script>
</body></html>`;

const CALL_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "connect-src https://api.anam.ai https://connect.anam.ai wss://connect.anam.ai",
  // Anam's storage for idle videos, as returned by its avatar API.
  "media-src 'self' blob: https://anam-prod.3b4e2c62766b488dfadbba0f05120797.r2.cloudflarestorage.com",
  "img-src 'self' data: blob:",
  "style-src 'unsafe-inline'",
  "base-uri 'none'",
  "frame-ancestors 'self'",
].join("; ");

interface CallRecord {
  kind: "start" | "end";
  persona?: string;
  sessionKey?: string;
  durationSec?: number;
  reason?: string;
  anamSessionIds?: string[];
  replyMs?: number[];
}

// What was said is not repeated here: every voice turn is already in the chat.
function recordText(label: string, input: CallRecord): string {
  if (input.kind === "start") return `Video call with ${label} started.`;
  const ids = input.anamSessionIds ?? [];
  const replies = (input.replyMs ?? []).map((ms) => `${(ms / 1000).toFixed(1)}s`);
  return `Video call with ${label} ended after ${formatDuration(input.durationSec ?? 0)} (${input.reason ?? "unknown"}).` +
    (ids.length ? ` Anam session${ids.length > 1 ? "s" : ""}: ${ids.join(", ")}.` : "") +
    // Timings ride the handover record that already lands in the
    // chat, so nobody has to eyeball the status line mid-call.
    (replies.length ? ` Reply times, speech end to first audio sent: ${replies.join(", ")}.` : "");
}

async function appendToChat(api: OpenClawPluginApi, agentId: string, sessionKey: string, type: string, text: string) {
  const generation = await api.runtime.system.captureSessionGeneration({ agentId, sessionKey });
  if (!generation) throw new Error(`anam-avatar: no session found for ${sessionKey}`);
  const result = await api.runtime.system.postSessionNotice({
    generation,
    notice: { type, text, data: {} },
    idempotencyKey: `anam-avatar:${randomUUID()}`,
    // The model never sees the notice row, only this.
    systemEvent: text,
  });
  if (result.status !== "posted") {
    const why = result.status === "failed" ? result.error : result.reason;
    throw new Error(`anam-avatar: call record ${result.status}: ${why}`);
  }
}

// https.request, not fetch. Measured 2026-12-21: supply answered
// POST /tala-session 200 in about 1 s on every attempt and Node
// fetch in the Sprite was healthy, but fetch inside the gateway
// process never completed receiving the response (30 s timeout).
// Cause inside the gateway is unproven; https.request completes.
// Do not swap back without a live call proving fetch completes.
function postJson(url: string, headers: Record<string, string>, body: unknown): Promise<{ status: number; text: string }> {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const request = httpsRequest(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload), ...headers },
      timeout: 30_000,
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString() }));
    });
    request.on("timeout", () => request.destroy(new Error("timeout after 30s")));
    request.on("error", (error: NodeJS.ErrnoException) =>
      reject(new Error(`supply request to ${new URL(url).host} failed: ${error.code ?? ""} ${error.message}`)));
    request.end(payload);
  });
}

function accessHeaders(): Record<string, string> {
  const { CF_ACCESS_CLIENT_ID: id, CF_ACCESS_CLIENT_SECRET: secret } = process.env;
  return id && secret ? { "CF-Access-Client-Id": id, "CF-Access-Client-Secret": secret } : {};
}

function refusalText(status: number, text: string): string {
  let message: unknown;
  try {
    message = (JSON.parse(text) as { error?: { message?: unknown } } | null)?.error?.message;
  } catch {
    // Cloudflare answers with a page, not JSON, when the relay itself is down.
    message = undefined;
  }
  if (typeof message !== "string" || !message) return `supply ${status}: ${text.slice(0, 300)}`;
  return status === 404 ? message : `supply ${status}: ${message}`;
}

// The end route sits below the session route.
function endUrlOf(supplyUrl: string): string {
  const url = new URL(supplyUrl);
  url.pathname = url.pathname.replace(/\/?$/, "/end");
  return url.href;
}

function registerCallPage(api: OpenClawPluginApi) {
  const shared = { "Content-Security-Policy": CALL_CSP, "Cache-Control": "no-store" };
  api.registerHttpRoute({
    path: "/plugins/anam-avatar/call",
    match: "prefix",
    auth: "plugin",
    handler(req, res) {
      const { pathname } = new URL(req.url ?? "/", "http://localhost");
      if (pathname === "/plugins/anam-avatar/call/bundle.js") {
        res.writeHead(200, { ...shared, "Content-Type": "text/javascript; charset=utf-8" });
        res.end(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "call-frame.js")));
      } else if (pathname === "/plugins/anam-avatar/call") {
        res.writeHead(200, {
          ...shared,
          "Content-Type": "text/html; charset=utf-8",
          "Permissions-Policy": "microphone=(self), autoplay=(self)",
        });
        res.end(CALL_HTML);
      } else {
        res.writeHead(404);
        res.end();
      }
      return true;
    },
  });
}

const plugin = defineFeaturePlugin({
  contract,
  name: "Anam Avatar",
  description: "Anam face layer for OpenClaw, client-side brain.",
  setup(api, events) {
    const config = ((api as { pluginConfig?: PluginConfig }).pluginConfig ??
      (api.config as { plugins?: { entries?: Record<string, { config?: PluginConfig }> } })
        ?.plugins?.entries?.["anam-avatar"]?.config ??
      {}) as PluginConfig;
    const personas = config.personas?.length ? config.personas : DEFAULT_PERSONAS;
    const personaOf = (id?: string) => personas.find((p) => p.id === id) ?? personas[0];
    registerCallPage(api);
    const supplyAddress = () => {
      const supplyUrl = config.supplyUrl ?? process.env.ANAM_SUPPLY_URL;
      if (!supplyUrl) throw new Error("anam-avatar: set plugins.entries.anam-avatar.config.supplyUrl");
      return supplyUrl;
    };
    const askSupply = async (url: string, body: unknown) => {
      const { status, text } = await postJson(url, accessHeaders(), body);
      if (status < 200 || status >= 300) throw new Error(refusalText(status, text));
      return JSON.parse(text) as unknown;
    };
    const turns = createAgentTurns(api, (piece) => events.emit("reply_chunk", piece));
    return {
      reply: ({ text, persona, sessionKey, turnId }: { text: string; persona?: string; sessionKey?: string; turnId: string }) =>
        turns.reply({ turnId, text, sessionKey, agentId: personaOf(persona).agentId }),
      steer: (input: { turnId: string; text: string }) => turns.steer(input),
      interrupt: (input: { turnId: string }) => turns.interrupt(input),
      async handover(input: CallRecord) {
        const { label, agentId } = personaOf(input.persona);
        const type = input.kind === "start" ? "call-started" : "call-ended";
        await appendToChat(api, agentId, sessionKeyOf(agentId, input.sessionKey), type, recordText(label, input));
        return { recorded: true };
      },
      async personas() {
        return { personas };
      },
      async start_session({ persona }: { persona?: string }) {
        const answer = await askSupply(supplyAddress(), { persona: personaOf(persona).id });
        const { sessionToken, idleVideoUrl, faceState } = answer as
          { sessionToken: string; idleVideoUrl?: string | null; faceState?: string };
        return { sessionToken, ...(idleVideoUrl ? { idleVideoUrl } : {}), ...(faceState ? { faceState } : {}) };
      },
      async end_session({ sessionId }: { sessionId: string }) {
        const { ended } = await askSupply(endUrlOf(supplyAddress()), { sessionId }) as { ended: boolean };
        return { ended };
      },
    };
  },
});

// Workaround: defineFeaturePlugin has no settings option and declares none.
const metadata = getToolPluginMetadata(plugin);
if (metadata) metadata.configSchema = { ...PluginConfig };

export default plugin;
