import { randomUUID } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveStateDir } from "openclaw/plugin-sdk/state-paths";
import { defineFeaturePlugin } from "openclaw/plugin-sdk/feature-plugin";
import { getToolPluginMetadata } from "openclaw/plugin-sdk/tool-plugin";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { readJsonBodyWithLimit } from "openclaw/plugin-sdk/webhook-request-guards";
import { isSilentReplyText } from "openclaw/plugin-sdk/reply-runtime";
import { CALL_WIDGET, contract } from "./contract.js";
import { SAVE_PERSONA, fromSupply, toSupply } from "./personas.js";
import { VERSION } from "./version.js";
// Not closed: the gateway refuses to load a plugin when its settings hold an unknown name.
const PluginConfig = Type.Object({ supplyUrl: Type.Optional(Type.String({ format: "uri" })) });
const CALL_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Video call</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="/plugins/anam-avatar/call/main.css?v=${VERSION}"></head>
<body><div id="root">The call screen is loading. If this stays, close OpenClaw and open it again.</div>
<script src="/plugins/anam-avatar/call/main.js?v=${VERSION}"></script>
</body></html>`;
const CALL_CSP = [
    "default-src 'none'",
    "script-src 'self'",
    // 'self' is OpenClaw's chat endpoint, which runs the agent.
    "connect-src 'self' https://api.anam.ai https://connect.anam.ai wss://connect.anam.ai",
    // Anam's avatar API gives a signed link to the idle video; its host is Anam's to change.
    "media-src 'self' blob: https:",
    "img-src 'self' data: blob:",
    "style-src 'self' 'unsafe-inline'",
    "base-uri 'none'",
    "frame-ancestors 'self'",
].join("; ");
function formatDuration(totalSec) {
    const sec = Math.max(0, Math.round(totalSec));
    const minutes = Math.floor(sec / 60);
    return minutes ? `${minutes}m ${String(sec % 60).padStart(2, "0")}s` : `${sec}s`;
}
// What was said is not repeated here: every voice turn is already in the chat.
function recordText(input) {
    if (input.kind === "start")
        return `Video call with ${input.label} started.`;
    const ids = input.anamSessionIds ?? [];
    return `Video call with ${input.label} ended after ${formatDuration(input.durationSec ?? 0)} (${input.reason ?? "unknown"}).` +
        (ids.length ? ` Anam session${ids.length > 1 ? "s" : ""}: ${ids.join(", ")}.` : "");
}
async function appendToChat(api, sessionKey, type, text) {
    const agentId = /^agent:([^:]+):/.exec(sessionKey)?.[1];
    if (!agentId)
        throw new Error(`anam-avatar: ${sessionKey} names no agent`);
    const generation = await api.runtime.system.captureSessionGeneration({ agentId, sessionKey });
    if (!generation)
        throw new Error(`anam-avatar: no session found for ${sessionKey}`);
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
function requestJson(method, url, body) {
    const payload = body === undefined ? "" : JSON.stringify(body);
    return new Promise((resolve, reject) => {
        const request = httpsRequest(url, {
            method,
            headers: {
                ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
                ...accessHeaders(),
            },
            timeout: 30_000,
        }, (response) => {
            const chunks = [];
            response.on("data", (chunk) => chunks.push(chunk));
            response.on("end", () => resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString() }));
        });
        request.on("timeout", () => request.destroy(new Error("timeout after 30s")));
        request.on("error", (error) => reject(new Error(`supply request to ${url.host} failed: ${error.code ?? ""} ${error.message}`)));
        request.end(payload);
    });
}
function accessHeaders() {
    const { CF_ACCESS_CLIENT_ID: id, CF_ACCESS_CLIENT_SECRET: secret } = process.env;
    return id && secret ? { "CF-Access-Client-Id": id, "CF-Access-Client-Secret": secret } : {};
}
function refusalText(status, text) {
    let message;
    try {
        message = JSON.parse(text)?.error?.message;
    }
    catch {
        // Cloudflare answers with a page, not JSON, when the relay itself is down.
        message = undefined;
    }
    return typeof message === "string" && message ? message : `supply ${status}: ${text.slice(0, 300)}`;
}
// The idle video of the last mint, cached per persona under the gateway's state
// directory — not beside the plugin: a plugin update can run the code from a
// prepared copy, and the cache must survive that. Fresh on every call, because
// the mint that made it is the same one the call uses; between calls the persona
// screen plays the file instead of minting a token just to look at a face.
const FACE_CACHE_DIR = join(resolveStateDir(process.env), "anam-avatar", "face-cache");
/** Download one signed asset URL and leave the bytes on disk; a failure leaves the old file alone. */
async function cacheIdleVideo(personaId, url) {
    const target = join(FACE_CACHE_DIR, `${encodeURIComponent(personaId)}.mp4`);
    const partial = `${target}.part`;
    try {
        mkdirSync(FACE_CACHE_DIR, { recursive: true });
        const answer = await fetchVideo(url);
        if (!answer || answer.status !== 200 || !answer.stream)
            return;
        const write = createWriteStream(partial);
        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("the download did not finish in 30 s")), 30_000);
            answer.stream.on("error", reject);
            write.on("error", reject);
            write.on("finish", () => { clearTimeout(timer); resolve(); });
            answer.stream.pipe(write);
        });
        renameSync(partial, target);
    }
    catch (error) {
        rmSync(partial, { force: true });
        console.warn(`anam-avatar: idle video not cached: ${String(error)}`);
    }
}
/** The asset host is Anam's to choose; their links are https. */
async function fetchVideo(url) {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:")
        return undefined;
    return new Promise((resolve, reject) => {
        const req = httpsRequest(parsed, { method: "GET", timeout: 20_000 }, (up) => {
            if ((up.statusCode ?? 500) !== 200) {
                up.resume();
                resolve({ status: up.statusCode ?? 500, stream: undefined });
                return;
            }
            resolve({ status: 200, stream: up });
        });
        req.on("timeout", () => req.destroy(new Error("the asset host did not answer in 20 s")));
        req.on("error", reject);
        req.end();
    });
}
const CALL_FILES = { "main.js": "text/javascript; charset=utf-8", "main.css": "text/css; charset=utf-8" };
function registerCallPage(api) {
    const shared = { "Content-Security-Policy": CALL_CSP, "Cache-Control": "no-store" };
    api.registerHttpRoute({
        path: "/plugins/anam-avatar/call",
        match: "prefix",
        auth: "plugin",
        handler(req, res) {
            const { pathname } = new URL(req.url ?? "/", "http://localhost");
            const file = pathname.slice("/plugins/anam-avatar/call/".length);
            if (Object.hasOwn(CALL_FILES, file)) {
                // Its address names the version, so a new one is never answered from the cache.
                res.writeHead(200, { "Content-Type": CALL_FILES[file], "Cache-Control": "private, max-age=31536000, immutable" });
                res.end(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "call", file)));
            }
            else if (pathname === "/plugins/anam-avatar/call") {
                res.writeHead(200, {
                    ...shared,
                    "Content-Type": "text/html; charset=utf-8",
                    "Permissions-Policy": "microphone=(self), autoplay=(self)",
                });
                res.end(CALL_HTML);
            }
            else if (pathname.startsWith("/plugins/anam-avatar/call/face/")) {
                // A cached idle video, named `<persona>.mp4`; the persona screen plays it so
                // that looking at a face mints nothing. Only simple names inside the cache
                // directory are served, and the disk is the truth — a restart needs no warm-up.
                const name = pathname.slice("/plugins/anam-avatar/call/face/".length);
                const safe = name.length > 0 && !name.includes("/") && !name.includes("\\") && !name.includes("..") && name.endsWith(".mp4");
                const file = safe ? join(FACE_CACHE_DIR, name) : undefined;
                if (!file || !existsSync(file)) {
                    res.writeHead(404);
                    res.end();
                }
                else {
                    res.writeHead(200, { "Content-Type": "video/mp4", "Cache-Control": "no-store" });
                    res.end(readFileSync(file));
                }
            }
            else {
                res.writeHead(404);
                res.end();
            }
            return true;
        },
    });
}
// Server-side brain: supply forwards one Anam turn here with the
// identity card; the turn runs in-process on the named agent's
// session via the runtime and streams back as OpenAI SSE chunks.
const SUPPLY_JWKS = createRemoteJWKSet(new URL("https://oidc.vercel.com/pricekr1221-1472/.well-known/jwks"));
const TurnBody = Type.Object({
    agentId: Type.String({ minLength: 1 }),
    sessionKey: Type.String({ minLength: 1 }),
    text: Type.String(),
});
function registerLlmRoute(api) {
    // One live turn per chat. Anam drops a request when the owner speaks
    // again and only the newest sentence counts, so a new turn aborts the
    // one before it instead of queueing behind an answer nobody will hear.
    const liveTurns = new Map();
    api.registerHttpRoute({
        path: "/plugins/anam-avatar/llm",
        match: "exact",
        auth: "plugin",
        async handler(req, res) {
            const fail = (status, message) => {
                res.writeHead(status, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: { message } }));
                return true;
            };
            const card = req.headers["x-vercel-oidc-token"];
            if (typeof card !== "string")
                return fail(401, "unauthorized");
            try {
                await jwtVerify(card, SUPPLY_JWKS, {
                    issuer: "https://oidc.vercel.com/pricekr1221-1472",
                    audience: "https://vercel.com/pricekr1221-1472",
                    subject: "owner:pricekr1221-1472:project:origin-533be6f4:environment:production",
                });
            }
            catch (error) {
                const code = error.code ?? error.name;
                console.warn(`anam-avatar: turn card refused: ${code}`);
                return fail(401, "unauthorized");
            }
            const read = await readJsonBodyWithLimit(req, { maxBytes: 64 * 1024, timeoutMs: 10_000 });
            if (!read.ok)
                return fail(400, read.error);
            if (!Value.Check(TurnBody, read.value))
                return fail(400, "agentId, sessionKey and text are required");
            const body = read.value;
            if (!body.sessionKey.startsWith(`agent:${body.agentId}:`)) {
                return fail(400, "sessionKey does not name agentId");
            }
            const cfg = api.config;
            const workspaceDir = api.runtime.agent.resolveAgentWorkspaceDir(cfg, body.agentId);
            const entry = await api.runtime.agent.session.getSessionEntryAsync({
                agentId: body.agentId, sessionKey: body.sessionKey,
            }).catch(() => undefined);
            const abort = new AbortController();
            liveTurns.get(body.sessionKey)?.abort();
            liveTurns.set(body.sessionKey, abort);
            // Not on `req`: its "close" has passed once the body is read. A turn that goes on
            // after an interruption holds its chat, and every later question waits behind it.
            res.on("close", () => { if (!res.writableFinished)
                abort.abort(); });
            if (res.destroyed)
                abort.abort();
            let sent = "";
            let started = false;
            const chunk = (content, finish = null) => {
                if (!started) {
                    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
                    started = true;
                }
                const frame = {
                    id: `chatcmpl-${runId}`, created: Math.floor(Date.now() / 1000),
                    model: `openclaw/${body.agentId}`, object: "chat.completion.chunk",
                    choices: [{ index: 0, delta: content ? { content } : {}, finish_reason: finish, logprobs: null }],
                };
                res.write(`data: ${JSON.stringify(frame)}\n\n`);
            };
            const runId = randomUUID();
            try {
                await api.runtime.agent.ensureAgentWorkspace({ dir: workspaceDir });
                const result = await api.runtime.agent.runEmbeddedAgent({
                    agentId: body.agentId,
                    config: cfg,
                    sessionId: entry?.sessionId ?? `anam-avatar:${body.sessionKey}`,
                    sessionKey: body.sessionKey,
                    runId,
                    workspaceDir,
                    prompt: body.text,
                    timeoutMs: api.runtime.agent.resolveAgentTimeoutMs({ cfg }),
                    abortSignal: abort.signal,
                    terminalReplyExpectation: "required",
                    messageChannel: "anam",
                    onPartialReply: (payload) => {
                        const delta = payload.replace
                            ? (payload.text ?? "").slice(sent.length)
                            : payload.delta ?? (payload.text ?? "").slice(sent.length);
                        if (delta && !isSilentReplyText(payload.text)) {
                            sent += delta;
                            chunk(delta);
                        }
                    },
                });
                if (!sent) {
                    const text = (result.payloads ?? []).map((payload) => payload.text ?? "").join("");
                    if (text && !isSilentReplyText(text)) {
                        sent = text;
                        chunk(text);
                    }
                }
            }
            catch (error) {
                if (!started && !abort.signal.aborted)
                    return fail(502, `agent turn failed: ${error instanceof Error ? error.message : String(error)}`);
                if (!abort.signal.aborted)
                    console.warn(`anam-avatar: turn stream ended early: ${String(error)}`);
            }
            finally {
                if (liveTurns.get(body.sessionKey) === abort)
                    liveTurns.delete(body.sessionKey);
            }
            chunk("", "stop");
            res.write("data: [DONE]\n\n");
            res.end();
            return true;
        },
    });
}
const plugin = defineFeaturePlugin({
    contract,
    name: "Anam Avatar",
    description: "Anam face layer for OpenClaw, server-side brain.",
    setup(api) {
        const config = (api.pluginConfig ??
            api.config
                ?.plugins?.entries?.["anam-avatar"]?.config ??
            {});
        registerCallPage(api);
        registerLlmRoute(api);
        api.session.controls.registerControlUiDescriptor({
            surface: "widget",
            id: CALL_WIDGET,
            label: "Video call",
            description: "A video call with this chat's agent.",
            icon: "video",
            requiredScopes: ["operator.write"],
        });
        const askSupply = async (method, path, body) => {
            const supplyUrl = config.supplyUrl ?? process.env.ANAM_SUPPLY_URL;
            if (!supplyUrl)
                throw new Error("anam-avatar: set plugins.entries.anam-avatar.config.supplyUrl");
            const { status, text } = await requestJson(method, new URL(path, supplyUrl), body);
            if (status < 200 || status >= 300)
                throw new Error(refusalText(status, text));
            return JSON.parse(text);
        };
        // A picture is too long for OpenClaw's standard plugin actions.
        api.registerGatewayMethod(SAVE_PERSONA, async ({ params, respond }) => {
            try {
                const { id, create, fields } = params;
                if (!id || !fields)
                    throw new Error("a persona needs an id and fields");
                const caller = { owner: true };
                const { persona } = await (create
                    ? askSupply("POST", "/personas", { caller, fields: { id, ...toSupply(fields) } })
                    : askSupply("PATCH", `/personas/${encodeURIComponent(id)}`, { caller, fields: toSupply(fields) }));
                respond(true, fromSupply(persona));
            }
            catch (error) {
                respond(false, undefined, { code: "INVALID_REQUEST", message: error instanceof Error ? error.message : String(error) });
            }
        }, { scope: "operator.write" });
        return {
            async handover(input) {
                const type = input.kind === "start" ? "call-started" : "call-ended";
                await appendToChat(api, input.sessionKey, type, recordText(input));
                return { recorded: true };
            },
            async log({ text }) {
                const { recorded } = await askSupply("POST", "/log", { version: VERSION, line: text });
                return { recorded };
            },
            async personas() {
                const { personas } = await askSupply("GET", "/personas");
                return { personas: personas.map(fromSupply) };
            },
            async voices({ search }) {
                const { voices } = await askSupply("GET", `/voices?${new URLSearchParams(search ? { search } : {})}`);
                return {
                    voices: voices.map(({ id, displayName, sampleUrl }) => ({ id, name: displayName ?? id, ...(sampleUrl ? { sampleUrl } : {}) })),
                };
            },
            async start_session(input) {
                // The whole input goes to supply's /session, which takes an optional sessionKey.
                const answer = await askSupply("POST", "/session", input);
                const { sessionToken, idleVideoUrl, faceState } = answer;
                // Cache while the mint is fresh: the call plays the live URL, later views of
                // the same persona play the file until the next mint replaces it.
                if (idleVideoUrl)
                    void cacheIdleVideo(input.persona, idleVideoUrl);
                return { sessionToken, ...(idleVideoUrl ? { idleVideoUrl } : {}), ...(faceState ? { faceState } : {}) };
            },
            async kill_sessions() {
                const answer = await askSupply("POST", "/sessions/kill", {});
                return { killed: answer.killed, still_live: answer.still_live };
            },
            async end_session({ sessionId }) {
                const { ended } = await askSupply("POST", "/session/end", { sessionId });
                return { ended };
            },
        };
    },
});
// Workaround: defineFeaturePlugin has no settings option and declares none.
const metadata = getToolPluginMetadata(plugin);
if (metadata)
    metadata.configSchema = { ...PluginConfig };
export default plugin;
