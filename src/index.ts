import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineFeaturePlugin } from "openclaw/plugin-sdk/feature-plugin";
import { contract } from "./contract.js";

// Plugin settings live in openclaw.json under
// plugins.entries.anam-avatar.config: supplyUrl and personas. A
// persona is the supply-side face/voice id; agentId is the OpenClaw
// agent whose main session answers. Separate names on purpose.
interface Persona { id: string; label: string; agentId: string }
interface PluginConfig { supplyUrl?: string; personas?: Persona[] }
const DEFAULT_PERSONAS: Persona[] = [{ id: "main", label: "main", agentId: "main" }];

// The call document: static, secret-free. Its CSP is the point — the
// Control UI shell CSP blocks the Anam SDK, this document allows Anam.
const CALL_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>Anam call</title></head>
<body style="margin:0;font-family:system-ui">
<script src="/plugins/anam-avatar/call/bundle.js"></script>
</body></html>`;

const CALL_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "connect-src https://api.anam.ai https://connect.anam.ai wss://connect.anam.ai",
  "media-src 'self' blob:",
  "img-src 'self' data: blob:",
  "style-src 'unsafe-inline'",
  "base-uri 'none'",
  "frame-ancestors 'self'",
].join("; ");


export default defineFeaturePlugin({
  contract,
  name: "Anam Avatar",
  description: "Anam face layer for OpenClaw, client-side brain.",
  setup(api) {
    const config = ((api as { pluginConfig?: PluginConfig }).pluginConfig ??
      (api.config as { plugins?: { entries?: Record<string, { config?: PluginConfig }> } })
        ?.plugins?.entries?.["anam-avatar"]?.config ??
      {}) as PluginConfig;
    const personas = config.personas?.length ? config.personas : DEFAULT_PERSONAS;
    const personaOf = (id?: string) => personas.find((p) => p.id === id) ?? personas[0];
    api.registerHttpRoute({
      path: "/plugins/anam-avatar/call",
      match: "prefix",
      auth: "plugin",
      handler(req, res) {
        const url = new URL(req.url ?? "/", "http://localhost");
        if (url.pathname === "/plugins/anam-avatar/call/bundle.js") {
          const bundle = join(dirname(fileURLToPath(import.meta.url)), "call-frame.js");
          res.writeHead(200, {
            "Content-Type": "text/javascript; charset=utf-8",
            "Content-Security-Policy": CALL_CSP,
            "Cache-Control": "no-cache",
          });
          res.end(readFileSync(bundle));
          return true;
        }
        if (url.pathname === "/plugins/anam-avatar/call") {
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy": CALL_CSP,
            "Permissions-Policy": "microphone=(self), autoplay=(self)",
            "Cache-Control": "no-cache",
          });
          res.end(CALL_HTML);
          return true;
        }
        res.writeHead(404);
        res.end();
        return true;
      },
    });
    return {
      async reply({ text, persona, sessionKey }: { text: string; persona?: string; sessionKey?: string }) {
        const agentId = personaOf(persona).agentId;
        const key = sessionKey ?? `agent:${agentId}:main`;
        if (!key.startsWith(`agent:${agentId}:`)) {
          throw new Error(`anam-avatar: session ${key} does not belong to agent ${agentId}`);
        }
        // Not cached: /new or a reset changes the sessionId, and the runner rejects a stale one.
        const entry = await api.runtime.agent.session.getSessionEntryAsync({ agentId, sessionKey: key });
        if (!entry?.sessionId) throw new Error(`anam-avatar: no session found for ${key}`);
        const config = api.config;
        const result = await api.runtime.agent.runEmbeddedAgent({
          agentId,
          sessionKey: key,
          sessionId: entry.sessionId,
          runId: randomUUID(),
          workspaceDir: api.runtime.agent.resolveAgentWorkspaceDir(config, agentId),
          timeoutMs: api.runtime.agent.resolveAgentTimeoutMs({ cfg: config }),
          prompt: text,
          config,
        });
        const payloads = (result as { payloads?: Array<{ text?: string }> }).payloads ?? [];
        const replyText = payloads.map((x) => x.text ?? "").join("\n").trim();
        if (!replyText) throw new Error("anam-avatar: agent returned no text");
        return { text: replyText };
      },
      async personas() {
        return { personas };
      },
      async start_session({ persona }: { persona?: string }) {
        const man = personaOf(persona).id;
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
        };
        if (process.env.AGENT_TOKEN) {
          headers.Authorization = `Bearer ${process.env.AGENT_TOKEN}`;
        }
        if (process.env.CF_ACCESS_CLIENT_ID && process.env.CF_ACCESS_CLIENT_SECRET) {
          headers["CF-Access-Client-Id"] = process.env.CF_ACCESS_CLIENT_ID;
          headers["CF-Access-Client-Secret"] = process.env.CF_ACCESS_CLIENT_SECRET;
        }
        const supplyUrl = config.supplyUrl ?? process.env.ANAM_SUPPLY_URL;
        if (!supplyUrl) throw new Error("anam-avatar: set plugins.entries.anam-avatar.config.supplyUrl");
        // https.request, not fetch: fetch inside the gateway never
        // completed this call (supply answered 200 in ~1s every
        // time, measured in Vercel logs 2026-12-21).
        const payload = JSON.stringify({ man });
        const { status, text } = await new Promise<{ status: number; text: string }>(
          (resolve, reject) => {
            const req = httpsRequest(
              supplyUrl,
              {
                method: "POST",
                headers: { ...headers, "Content-Length": Buffer.byteLength(payload) },
                timeout: 30_000,
              },
              (res) => {
                const chunks: Buffer[] = [];
                res.on("data", (chunk) => chunks.push(chunk));
                res.on("end", () =>
                  resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString() }),
                );
              },
            );
            req.on("timeout", () => req.destroy(new Error("timeout after 30s")));
            req.on("error", (error) =>
              reject(
                new Error(
                  `supply request to ${new URL(supplyUrl).host} failed: ${(error as { code?: string }).code ?? ""} ${error.message}`,
                ),
              ),
            );
            req.end(payload);
          },
        );
        if (status < 200 || status >= 300) throw new Error(`supply ${status}: ${text}`);
        const data = JSON.parse(text) as { sessionToken: string };
        return { sessionToken: data.sessionToken };
      },
    };
  },
});
