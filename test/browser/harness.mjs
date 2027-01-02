// The real panel, call page and Anam SDK, against a fake local Anam, supply and OpenClaw.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { test as base, expect } from "@playwright/test";
import { build } from "esbuild";
import { PEER_PAGE } from "./anam-peer.mjs";

const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const token = ["e30", Buffer.from("{}").toString("base64"), "x"].join(".");
const SDK_STUB = `export const defineFeatureContract = (c) => c;
export const createFeatureClient = (_contract, host) => host.client;
export const defineControlUiPlugin = (plugin) => plugin;`;

async function bundle(entry, options) {
  const result = await build({
    entryPoints: [entry], bundle: true, write: false, outdir: "out", loader: { ".css": "empty" }, define: { "process.env.NODE_ENV": '"production"' }, ...options,
    plugins: [{
      name: "openclaw",
      setup(b) {
        b.onResolve({ filter: /^openclaw\// }, () => ({ path: "openclaw", namespace: "stub" }));
        b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: SDK_STUB }));
      },
    }],
  });
  return result.outputFiles[0].text;
}

// The chat view comes from the address: "#widget" is a chat's dashboard,
// "" the sidebar page with no chat. In "#header" the call page is not
// there until the chat's own button is pressed.
const PAGE = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><body style="margin:0"><script type="module">
import plugin from "/panel.js";
const view = () => location.hash.replace(/^#/, "");
const fromHeader = view() === "header";
window.__starts = [];
const answers = {
  personas: () => ({ personas: [["other", "Other"], ["off", "Switched off"], ["long", "A rather long name"], ["main", "Main"]]
    .map(([id, label]) => ({ id, label, agentId: id === "long" ? "main" : id, enabled: id !== "off", locked: false })) }),
  kill_sessions: () => ({ killed: 0, still_live: 0 }),
  start_session: (input) => { window.__starts.push(input); return { sessionToken: "${token}" }; },
  end_session: () => ({ ended: true }),
  handover: () => ({ recorded: true }),
  log: () => ({ recorded: true }),
};
const host = {
  client: { on: () => () => {}, invoke: async (operation, input) => answers[operation](input) },
  request: async () => ({}),
  agents: { rows: [{ id: "main" }], refresh: async () => {} },
  onEvent: () => () => {},
};
const pages = {}, chat = { sessionKey: view() === "faceless" ? "agent:nobody:chat" : "agent:main:chat" };
plugin.activate({
  ...host,
  navigation: { openPage: ({ id, params }) => pages[id].mount(document.body, { host, props: params }) },
  ui: {
    registerNavigation() {},
    registerPanel() {},
    registerWidget(widget) { if (view() === "widget") widget.mount(document.body, { host, props: chat }); },
    registerPage(page) {
      pages[page.id] = page;
      // "#sidebar" is the sidebar page with no chat at all; "" is a chat
      // view. In "#widget" and "#header" the page mounts itself.
      if (view() === "sidebar") page.mount(document.body, { host, props: {} });
      else if (!view() || view() === "faceless") page.mount(document.body, { host, props: chat });
    },
    registerAction(action) {
      if (!fromHeader) return;
      const button = document.body.appendChild(document.createElement("button"));
      button.textContent = action.label;
      button.onclick = () => action.run({ ...chat, agentId: "main" });
    },
  },
});
</script>`;

/** Answers the SDK's offer with a picture and a tone, and reports what each side says. */
export class FakeAnam {
  /** Takes the place of every host but this machine, so no test can reach the real Anam. */
  async replace(context) {
    await context.route((url) => url.hostname !== "127.0.0.1", async (route) => {
      const url = new URL(route.request().url());
      if (!url.hostname.endsWith(".anam.ai")) return route.abort();
      const json = url.pathname.endsWith("/engine/session") ? {
        sessionId: "s-1", engineHost: "connect.anam.ai", engineProtocol: "https", signallingEndpoint: "/ws",
        clientConfig: { heartbeatIntervalSeconds: 5, maxWsReconnectionAttempts: 5, iceServers: [] },
      } : {};
      return route.fulfill({ json, headers: { "Access-Control-Allow-Origin": "*" } });
    });
    await context.routeWebSocket(/^wss:\/\/connect\.anam\.ai\//, (socket) => {
      const send = (actionType, payload) => socket.send(JSON.stringify({ actionType, sessionId: "s-1", payload }));
      socket.onMessage(async (raw) => {
        const { actionType, payload } = JSON.parse(raw);
        if (actionType === "heartbeat") send("heartbeat", { seq: payload.seq });
        if (actionType !== "offer") return;
        send("answer", await this.peer.evaluate((offer) => window.answer(offer), payload.connectionDescription));
        send("sessionready", { sendsHeartbeatAcks: true });
      });
    });
  }

  says(role, text, { id = crypto.randomUUID(), end = true } = {}) {
    return this.peer.evaluate((data) => window.tell("speechText", data),
      { message_id: id, content_index: 0, content: text, role, end_of_speech: end, interrupted: false });
  }
}

function site(built) {
  const source = readFileSync("src/index.ts", "utf8");
  const callHtml = source.match(/const CALL_HTML = `([\s\S]*?)`;/)[1].replaceAll("${VERSION}", "test");
  const csp = [...source.match(/const CALL_CSP = \[([\s\S]*?)\]\.join/)[1].matchAll(/^\s*"(.*)",$/gm)].map((line) => line[1]).join("; ");
  const files = {
    "/": ["text/html", PAGE],
    "/peer": ["text/html", PEER_PAGE],
    "/panel.js": ["text/javascript", built.panel],
    "/plugins/anam-avatar/call": ["text/html", callHtml],
    "/plugins/anam-avatar/call/main.js": ["text/javascript", built.page],
    "/plugins/anam-avatar/call/main.css": ["text/css", built.css],
  };
  return createServer((request, response) => {
    const path = request.url.split("?")[0];
    if (!files[path]) { response.writeHead(404); return response.end(); }
    const [type, content] = files[path];
    response.writeHead(200, { "Content-Type": type, ...(path.endsWith("/call") ? { "Content-Security-Policy": csp } : {}) });
    response.end(content);
  });
}

export const test = base.extend({
  built: [async ({}, use) => {
    const css = execFileSync("node_modules/.bin/tailwindcss", ["-i", "src/call/styles.css"], { stdio: ["ignore", "pipe", "ignore"] });
    const [panel, page] = await Promise.all([
      bundle("src/control-ui.ts", { format: "esm" }),
      bundle("src/call/main.tsx", { format: "iife", tsconfig: "src/call/tsconfig.json" }),
    ]);
    await use({ css, panel, page });
  }, { scope: "worker" }],
  call: async ({ context, built }, use) => {
    const server = site(built);
    await new Promise((resolve) => { server.listen(0, "127.0.0.1", resolve); });
    const address = `http://127.0.0.1:${server.address().port}`;
    const anam = new FakeAnam();
    await anam.replace(context);
    anam.peer = await context.newPage();
    await anam.peer.goto(`${address}/peer`);
    const page = await context.newPage();
    const frame = page.frameLocator("iframe");
    await use({
      page, frame, anam,
      open: (view = "") => page.goto(`${address}/#${view}`),
      status: frame.getByRole("status"),
      /** Whether the live picture moves with its sound on, not what a label says. */
      async plays() {
        const look = () => frame.locator("#anam-live").evaluate((v) => ({ time: v.currentTime, paused: v.paused, muted: v.muted, width: v.videoWidth }));
        const before = await look();
        await pause(700);
        const after = await look();
        return !after.paused && !after.muted && after.width > 0 && after.time > before.time;
      },
    });
    server.closeAllConnections();
    server.close();
  },
});
export { expect };
