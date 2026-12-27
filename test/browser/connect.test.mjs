// The real panel, call page and Anam SDK in a browser, against a fake
// local Anam. An update once left a browser with an old call page.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createSite } from "node:http";
import { createServer as createTls } from "node:https";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { build } from "esbuild";
import { chromium, firefox } from "playwright";
import { WebSocketServer } from "ws";

const OLD_CALL_PAGE = 'window.parent.postMessage({ type: "anam:frame-ready" }, "*");';
const SDK_STUB = `export const defineFeatureContract = (c) => c;
export const createFeatureClient = (_contract, host) => host.client;
export const defineControlUiPlugin = (plugin) => plugin;`;
const token = ["e30", Buffer.from("{}").toString("base64"), "x"].join(".");
// "/" mounts the page, "/#panel" the side panel in a flex row as OpenClaw
// draws it, "/#button" a chat with the header button that opens the page.
const PAGE = `<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/panel.css"><body><script type="module">
import plugin from "/panel.js";
const view = location.hash.slice(1);
const answers = { personas: { personas: [{ id: "main", label: "main", agentId: "main", enabled: true, locked: false }] }, start_session: { sessionToken: "${token}" } };
const client = { on: () => () => {}, invoke: async (operation) => answers[operation] ?? {} };
const host = { client, onEvent: () => () => {}, request: async () => ({}), agents: { rows: [{ id: "main" }] } };
const pages = {};
const add = (tag, style = "") => document.body.appendChild(Object.assign(document.createElement(tag), { style }));
plugin.activate({
  navigation: { openPage: ({ id, params }) => pages[id].mount(document.body, { host, props: params }) },
  ui: {
    registerNavigation() {},
    registerPage(page) {
      pages[page.id] = page;
      if (!view) page.mount(document.body, { host });
    },
    registerPanel(panel) {
      if (view === "panel") panel.mount(add("div", "display:flex;width:480px;height:600px"), { host, props: { sessionKey: "chat" } });
    },
    registerAction(action) {
      if (view === "button") add("button").onclick = () => action.run({ sessionKey: "chat", agentId: "main" });
    },
  },
});
</script>`;

const close = [];
const files = {};
let csp;
let anamPort;
let proxyPort;

const listen = (server) => new Promise((resolve) => {
  close.push(() => { server.closeAllConnections?.(); server.close(); });
  server.listen(0, "127.0.0.1", () => resolve(server.address().port));
});

async function bundle(entry, format) {
  const result = await build({
    entryPoints: [entry], bundle: true, format, write: false, outdir: "out", loader: { ".css": "empty" },
    plugins: [{
      name: "openclaw-stub",
      setup(b) {
        b.onResolve({ filter: /^openclaw\// }, () => ({ path: "openclaw", namespace: "stub" }));
        b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: SDK_STUB }));
      },
    }],
  });
  return result.outputFiles[0].text;
}

function fakeAnam() {
  const dir = mkdtempSync(join(tmpdir(), "anam-test-"));
  const [key, cert] = [join(dir, "key.pem"), join(dir, "cert.pem")];
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=anam.test"], { stdio: "ignore" });
  const options = { key: readFileSync(key), cert: readFileSync(cert) };
  rmSync(dir, { recursive: true });
  const server = createTls(options, (request, response) => {
    response.writeHead(200, {
      "Content-Type": "application/json", "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": request.headers["access-control-request-headers"] ?? "*",
    });
    response.end(JSON.stringify(!request.url.includes("/engine/session") ? {} : {
      sessionId: "s-1", engineHost: "connect.anam.ai", engineProtocol: "https", signallingEndpoint: "/ws",
      clientConfig: { heartbeatIntervalSeconds: 5, maxWsReconnectionAttempts: 5, iceServers: [] },
    }));
  });
  new WebSocketServer({ server }).on("connection", (socket) =>
    socket.send(JSON.stringify({ actionType: "sessionready", sessionId: "s-1", payload: {} })));
  return server;
}

// Sends Anam's names to the fake and refuses every other host.
function anamProxy() {
  return createSite((_request, response) => { response.writeHead(502); response.end(); })
    .on("connect", (request, socket) => {
      socket.on("error", () => {});
      if (!/^(api|connect)\.anam\.ai:443$/.test(request.url)) return socket.end("HTTP/1.1 502 Refused\r\n\r\n");
      const upstream = connect(anamPort, "127.0.0.1", () => {
        socket.write("HTTP/1.1 200 OK\r\n\r\n");
        upstream.pipe(socket).pipe(upstream);
      });
      upstream.on("error", () => socket.destroy());
    });
}

before(async () => {
  files.panel = await bundle("src/control-ui.ts", "esm");
  files.callPage = await bundle("src/call-frame.ts", "iife");
  const source = readFileSync("src/index.ts", "utf8").match(/const CALL_CSP = \[([\s\S]*?)\]\.join/)[1];
  csp = [...source.matchAll(/^\s*"(.*)",$/gm)].map((line) => line[1]).join("; ");
  anamPort = await listen(fakeAnam());
  proxyPort = await listen(anamProxy());
});
after(() => { for (const stop of close) stop(); });

async function openPanel(engine, options, callPage, view = "") {
  const port = await listen(createSite((request, response) => {
    const path = request.url.split("?")[0];
    const send = (type, body, headers = {}) => { response.writeHead(200, { "Content-Type": type, ...headers }); response.end(body); };
    if (path === "/") send("text/html", PAGE);
    else if (path === "/panel.js") send("text/javascript", files.panel);
    else if (path === "/panel.css") send("text/css", readFileSync("src/control-ui.css"));
    else if (path === "/plugins/anam-avatar/call") send("text/html", '<!doctype html><meta charset="utf-8"><body><script src="/bundle.js"></script>', { "Content-Security-Policy": csp });
    else if (path === "/bundle.js") send("text/javascript", callPage);
    else { response.writeHead(404); response.end(); }
  }));
  const browser = await engine.launch({ ...options, proxy: { server: `http://127.0.0.1:${proxyPort}`, bypass: "127.0.0.1" } });
  const page = await (await browser.newContext({ ignoreHTTPSErrors: true })).newPage();
  await page.goto(`http://127.0.0.1:${port}/#${view}`);
  return { browser, page };
}

const BROWSERS = {
  chromium: [chromium, { args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] }],
  firefox: [firefox, { firefoxUserPrefs: { "media.navigator.streams.fake": true, "media.navigator.permission.disabled": true } }],
};

for (const [name, [engine, options]] of Object.entries(BROWSERS)) {
  test(`${name}: a call connects`, { timeout: 45_000 }, async () => {
    const { browser, page } = await openPanel(engine, options, files.callPage);
    try {
      await page.waitForFunction(() => document.querySelector(".anam-name")?.textContent === "main");
      await page.waitForTimeout(500);
      await page.click(".anam-call");
      await page.locator(".anam-status", { hasText: /^Live/ }).waitFor({ timeout: 15_000 });
    } finally {
      await browser.close();
    }
  });

  test(`${name}: the Video call button starts a call`, { timeout: 45_000 }, async () => {
    const { browser, page } = await openPanel(engine, options, files.callPage, "button");
    try {
      await page.click("body > button");
      await page.locator(".anam-status", { hasText: /^Live/ }).waitFor({ timeout: 15_000 });
    } finally {
      await browser.close();
    }
  });

  test(`${name}: the side panel shows the call screen`, { timeout: 45_000 }, async () => {
    const { browser, page } = await openPanel(engine, options, files.callPage, "panel");
    try {
      await page.waitForFunction(() => document.querySelector(".anam-name")?.textContent === "main");
      const { width, height } = await page.locator(".anam-stage").boundingBox();
      assert.equal(width, 480);
      assert.ok(height > 300 && height <= 600, `height ${height}`);
      assert.match(await page.textContent(".anam-status"), /^Not in a call/);
    } finally {
      await browser.close();
    }
  });

  test(`${name}: a leftover call page asks for a reload at once`, { timeout: 45_000 }, async () => {
    const { browser, page } = await openPanel(engine, options, OLD_CALL_PAGE);
    try {
      await page.locator(".anam-caption", { hasText: "Reload this page" }).waitFor({ timeout: 10_000 });
      await page.click(".anam-call");
      assert.match(await page.textContent(".anam-status"), /^Not in a call/);
    } finally {
      await browser.close();
    }
  });
}
