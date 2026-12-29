// The real panel, call page and Anam SDK, against a fake local Anam, supply and OpenClaw.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer as createSite } from "node:http";
import { test as base, expect } from "@playwright/test";
import { build } from "esbuild";
import { PEER_PAGE } from "./anam-peer.mjs";

const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const token = ["e30", Buffer.from("{}").toString("base64"), "x"].join(".");
const SDK_STUB = `export const defineFeatureContract = (c) => c;
export const createFeatureClient = (_contract, host) => host.client;
export const defineControlUiPlugin = (plugin) => plugin;`;

const SHORT = [["CHANGE_FROM_MS = 135_000", "CHANGE_FROM_MS = 5_000"], ["CHANGE_LATEST_MS = 170_000", "CHANGE_LATEST_MS = 7_000"], ["minTimeout: 3_000", "minTimeout: 400"]];
const STALL = [["STALL_NOTICE_MS = 20_000", "STALL_NOTICE_MS = 1_500"]];
// The data channel opens late, or never: only the event's timing changes.
const CHANNEL = [["mine(() => this.onChannelOpen())", "mine(() => setTimeout(() => this.onChannelOpen(), 3_000))"]];
const NO_CHANNEL = [...CHANNEL.map(([from]) => [from, "mine(() => setTimeout(() => this.onChannelOpen(), 60_000))"]),
  ["CHANNEL_WAIT_MS = 15_000", "CHANNEL_WAIT_MS = 2_000"]];

async function bundle(entry, options, short) {
  const result = await build({
    entryPoints: [entry], bundle: true, write: false, outdir: "out", loader: { ".css": "empty" }, define: { "process.env.NODE_ENV": '"production"' }, ...options,
    plugins: [{
      name: "test",
      setup(b) {
        b.onResolve({ filter: /^openclaw\// }, () => ({ path: "openclaw", namespace: "stub" }));
        b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: SDK_STUB }));
        if (short) b.onLoad({ filter: /(machine|anam)\.ts$/ }, ({ path }) => ({ loader: "ts", contents: (short === "stall" ? STALL : short === "channel" ? CHANNEL : short === "nochannel" ? NO_CHANNEL : SHORT).reduce((text, [from, to]) => {
          if (!text.includes(from)) return text;
          return text.replace(from, to);
        }, readFileSync(path, "utf8")) }));
      },
    }],
  });
  return result.outputFiles[0].text;
}

// In "/#header" the page presses its own button: a press by Playwright would count as a person's tap.
const PAGE = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><body style="margin:0"><script type="module">
import plugin from "/panel.js";
const view = location.hash.slice(1);
window.lines = []; window.records = []; window.agentListeners = []; window.tokens = 0;
const personas = [
  { id: "main", label: "Main", agentId: "main", enabled: true, locked: false },
  { id: "second", label: "Second", agentId: "main", enabled: true, locked: false },
  { id: "off", label: "Switched off", agentId: "main", enabled: false, locked: false },
];
const answers = {
  personas: async () => { await new Promise((resolve) => setTimeout(resolve, Number(sessionStorage.personasTakeMs ?? 0))); return { personas }; },
  start_session: () => { window.tokens++; return { sessionToken: "${token}", idleVideoUrl: "/idle.webm" }; },
  end_session: async ({ sessionId }) => { await fetch("/supply-ends?" + sessionId, { keepalive: true }); return { ended: true }; },
  handover: (record) => { window.records.push(record); return { recorded: true }; },
  log: ({ text }) => { window.lines.push(text); return { recorded: true }; },
};
const host = {
  client: { on: () => () => {}, invoke: async (operation, input) => answers[operation](input) },
  request: async () => ({}),
  agents: { rows: [{ id: "main" }], refresh: async () => {} },
  onEvent: (name, listener) => { if (name === "agent") window.agentListeners.push(listener); return () => {}; },
};
const pages = {};
const key = { sessionKey: "agent:main:chat" };
plugin.activate({
  ...host,
  navigation: { openPage: ({ id, params }) => pages[id].mount(document.body, { host, props: params }) },
  ui: {
    registerNavigation() {},
    registerPage(page) {
      pages[page.id] = page;
      // OpenClaw cuts the connection it gave a view before it disposes of the view.
      window.openCall = () => {
        let cut = false;
        const invoke = async (...call) => { if (cut) throw new Error("aborted"); return host.client.invoke(...call); };
        const view = page.mount(document.body, { host: { ...host, client: { ...host.client, invoke } }, props: key });
        window.shown = { dispose() { cut = true; view.dispose(); } };
      };
      if (!view) window.openCall();
    },
    registerPanel(panel) {
      if (view !== "panel") return;
      const row = document.body.appendChild(document.createElement("div"));
      row.style.cssText = "display:flex;width:480px;height:600px";
      panel.mount(row, { host, props: key });
    },
    registerAction(action) { if (view === "header") setTimeout(() => action.run({ ...key, agentId: "main" }), 500); },
  },
});
</script>`;

const servers = [];
const listen = (server) => new Promise((resolve) => {
  servers.push(server);
  server.listen(0, "127.0.0.1", () => resolve(server.address().port));
});

/** It speaks one piece every 60 ms, and what it has not said when a session ends is lost. */
export class FakeAnam {
  sessions = 0;
  refusals = 0;
  startTakesMs = 0;
  spoken = "";
  open = 0;
  // The engine stops answering heartbeats, so talk chunks go unconfirmed and their stream fails.
  // "once" fails only the first talk stream; a resend on a fresh stream is confirmed and spoken.
  deliveryFails = false;
  // On the instance, not the socket: a delivery failure makes the SDK replace
  // its signalling socket, and the resend arrives on the new one.
  failedStream;
  confirming = false;

  startSession() {
    // The real Anam goes on counting a session that only the browser has stopped.
    if (this.refusals > 0 || this.counted) {
      this.refusals = Math.max(0, this.refusals - 1);
      return { status: 429, body: { error: "Concurrent session limit reached", message: "one at a time" } };
    }
    this.counted = `s-${++this.sessions}`;
    return { status: 200, body: {
      sessionId: this.counted, engineHost: "connect.anam.ai", engineProtocol: "https", signallingEndpoint: "/ws",
      clientConfig: { heartbeatIntervalSeconds: 5, maxWsReconnectionAttempts: 5, iceServers: [] },
    } };
  }

  tell(sessionId, ...message) { return this.peer.evaluate((m) => window.tell(...m), [sessionId, ...message]); }

  async hears(text) {
    const session = `s-${this.sessions}`, id = crypto.randomUUID();
    await this.tell(session, "userSpeechStarted", {});
    await this.tell(session, "userSpeechEnded", {});
    await pause(100);
    await this.tell(session, "speechText", { message_id: id, content_index: 0, content: text, role: "user", end_of_speech: true, interrupted: false });
  }

  /** One user message in pieces under one id; only the last piece ends the speech. */
  async hearsPieces(pieces) {
    const session = `s-${this.sessions}`, id = crypto.randomUUID();
    await this.tell(session, "userSpeechStarted", {});
    await this.tell(session, "userSpeechEnded", {});
    await pause(100);
    for (const [index, content] of pieces.entries()) {
      await this.tell(session, "speechText", {
        message_id: id, content_index: index, content, role: "user",
        end_of_speech: index === pieces.length - 1, interrupted: false,
      });
    }
  }

  /** Takes the place of every host but this machine, so no test can reach the real Anam. */
  async replace(context) {
    await context.route((url) => url.hostname !== "127.0.0.1", async (route) => {
      const url = new URL(route.request().url());
      if (!url.hostname.endsWith(".anam.ai")) return route.abort();
      const starts = url.pathname.endsWith("/engine/session");
      const { status, body } = starts ? this.startSession() : { status: 200, body: {} };
      if (starts) await pause(this.startTakesMs);
      return route.fulfill({ status, json: body, headers: { "Access-Control-Allow-Origin": "*" } });
    });
    await context.routeWebSocket(/^wss:\/\/connect\.anam\.ai\//, (socket) => this.serve(socket));
  }

  serve(socket) {
    const sessionId = new URL(socket.url()).searchParams.get("session_id");
    const send = (actionType, payload) => socket.send(JSON.stringify({ actionType, sessionId, payload }));
    const waiting = [];
    let message = 0;
    this.open++;
    const mouth = setInterval(() => {
      const next = waiting.shift();
      if (!next) return;
      // An engine that never confirms receipt does not speak the chunk either.
      if (this.deliveryFails === true || (this.deliveryFails === "once" && next.correlationId === this.failedStream)) return;
      this.spoken += next.content;
      void this.tell(sessionId, "speechText", { message_id: `p${sessionId}-${message}`, content_index: 0, content: next.content, role: "persona", end_of_speech: next.endOfSpeech, interrupted: false, correlationId: next.correlationId }).catch(() => {});
    }, 60);
    socket.onClose(() => { clearInterval(mouth); this.open--; });
    socket.onMessage(async (raw) => {
      const { actionType, payload } = JSON.parse(raw);
      if (actionType === "offer") {
        send("answer", await this.peer.evaluate(([id, offer]) => window.answer(id, offer), [sessionId, payload.connectionDescription]));
        send("sessionready", { sendsHeartbeatAcks: true });
      } else if (actionType === "heartbeat") {
        if (this.deliveryFails !== true && (this.deliveryFails !== "once" || this.confirming)) send("heartbeat", { seq: payload.seq });
      } else if (actionType === "talkstream") {
        if (this.deliveryFails === "once") {
          if (!this.failedStream) this.failedStream = payload.correlationId;
          else if (payload.correlationId !== this.failedStream) this.confirming = true;
        }
        if (payload.startOfSpeech) message++;
        waiting.push(payload);
      }
    });
    this.shutUp = () => { waiting.length = 0; };
    this.interrupt = async () => {
      const { correlationId } = waiting[0] ?? {};
      if (!correlationId) return;
      this.shutUp();
      await pause(150);
      send("talkinputstreaminterrupted", { correlationId });
    };
  }
}

// A server and not a Playwright route, because a route cannot answer piece by piece.
async function chatEndpoint(request, response, asked) {
  let body = "";
  for await (const part of request) body += part;
  const { messages, model } = JSON.parse(body);
  const words = messages.at(-1).content;
  const turn = { words, model, sessionKey: request.headers["x-openclaw-session-key"], cancelled: false, finished: false };
  asked.push(turn);
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  response.on("close", () => { if (!response.writableEnded) turn.cancelled = true; });
  const send = (content) => response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content } }] })}\n\n`);
  if (/never answers/.test(words)) { await new Promise((resolve) => response.on("close", resolve)); return; }
  if (/slow tool/.test(words)) {
    for (let i = 0; i < 8; i++) send(`look${i} `);
    await pause(2_500);
  }
  for (let i = 0; i < (/long/.test(words) ? 110 : 8); i++) {
    if (turn.cancelled) return;
    // A long answer is sentences, so a changeover remainder can resume at one.
    send(/long/.test(words) ? `long${i}. ` : `short${i} `);
    await pause(20);
  }
  turn.finished = true;
  response.end("data: [DONE]\n\n");
}

function site(files, asked, anam) {
  const source = readFileSync("src/index.ts", "utf8");
  const callHtml = source.match(/const CALL_HTML = `([\s\S]*?)`;/)[1].replaceAll("${VERSION}", "test");
  const csp = [...source.match(/const CALL_CSP = \[([\s\S]*?)\]\.join/)[1].matchAll(/^\s*"(.*)",$/gm)].map((line) => line[1]).join("; ");
  Object.assign(files, { "/": ["text/html", PAGE], "/peer": ["text/html", PEER_PAGE], "/plugins/anam-avatar/call": ["text/html", callHtml] });
  return createSite((request, response) => {
    const path = request.url.split("?")[0];
    if (path === "/v1/chat/completions") return chatEndpoint(request, response, asked);
    if (path === "/supply-ends") {
      if (request.url.endsWith(`?${anam.counted}`)) anam.counted = "";
      return response.end();
    }
    if (!files[path]) { response.writeHead(404); return response.end(); }
    const [type, content] = files[path];
    response.writeHead(200, { "Content-Type": type, ...(path.endsWith("/call") ? { "Content-Security-Policy": csp } : {}) });
    response.end(content);
  });
}

export const test = base.extend({
  short: [false, { option: true }],
  built: [async ({}, use) => {
    const page = { format: "iife", tsconfig: "src/call/tsconfig.json" };
    const css = execFileSync("node_modules/.bin/tailwindcss", ["-i", "src/call/styles.css"], { stdio: ["ignore", "pipe", "ignore"] });
    const [panel, normal, short, stall, channel, nochannel] = await Promise.all([bundle("src/control-ui.ts", { format: "esm" }), bundle("src/call/main.tsx", page), bundle("src/call/main.tsx", page, true), bundle("src/call/main.tsx", page, "stall"), bundle("src/call/main.tsx", page, "channel"), bundle("src/call/main.tsx", page, "nochannel")]);
    await use({ panel, css, normal, short, stall, channel, nochannel });
    for (const server of servers) { server.closeAllConnections?.(); server.close(); }
  }, { scope: "worker" }],
  call: async ({ browser, viewport, hasTouch, isMobile, userAgent, built, short }, use) => {
    const anam = new FakeAnam(), asked = [], files = {
      "/panel.js": ["text/javascript", built.panel],
      "/plugins/anam-avatar/call/main.js": ["text/javascript", short === "stall" ? built.stall : short === "channel" ? built.channel : short === "nochannel" ? built.nochannel : short ? built.short : built.normal],
      "/plugins/anam-avatar/call/main.css": ["text/css", built.css],
    };
    const port = await listen(site(files, asked, anam));
    const context = await browser.newContext({ viewport, hasTouch, isMobile, userAgent });
    await anam.replace(context);
    anam.peer = await context.newPage();
    await anam.peer.exposeFunction("fromCall", (_session, type) => { if (type === "interrupt") void anam.interrupt(); });
    await anam.peer.goto(`http://127.0.0.1:${port}/peer`);
    files["/idle.webm"] = ["video/webm", Buffer.from(await anam.peer.evaluate(() => window.recordLoop()))];
    const page = await context.newPage();
    const frame = page.frameLocator("iframe");
    await use({
      page, frame, anam, asked,
      open: (view = "") => page.goto(`http://127.0.0.1:${port}/#${view}`),
      press: (name) => frame.getByRole("button", { name }).click(),
      async type(text) {
        await frame.getByRole("textbox").fill(text);
        await frame.getByRole("textbox").press("Enter");
      },
      status: frame.getByTestId("status"),
      /** Whether the live picture moves with its sound on, not what a label says. */
      async plays() {
        const look = () => frame.locator("#anam-live").evaluate((v) => ({ time: v.currentTime, paused: v.paused, muted: v.muted, width: v.videoWidth }));
        const before = await look();
        await pause(700);
        const after = await look();
        return !after.paused && !after.muted && after.width > 0 && after.time > before.time;
      },
      agentEvent: (stream, data) => page.evaluate(([stream, data]) => { for (const l of window.agentListeners) l({ sessionKey: "agent:main:chat", stream, data }); }, [stream, data]),
      tokens: () => page.evaluate(() => window.tokens),
      lines: () => page.evaluate(() => window.lines),
      records: () => page.evaluate(() => window.records),
    });
    await context.close();
  },
});
export { expect };
