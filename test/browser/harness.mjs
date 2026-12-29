// The real panel, call page and Anam SDK in a browser, against a fake local Anam.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createSite } from "node:http";
import { createServer as createTls } from "node:https";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { WebSocketServer } from "ws";

const SDK_STUB = `export const defineFeatureContract = (c) => c;
export const createFeatureClient = (_contract, host) => host.client;
export const defineControlUiPlugin = (plugin) => plugin;`;

export const token = ["e30", Buffer.from("{}").toString("base64"), "x"].join(".");

const close = [];
export const stopAll = () => { for (const stop of close) stop(); };

export const listen = (server) => new Promise((resolve) => {
  close.push(() => { server.closeAllConnections?.(); server.close(); });
  server.listen(0, "127.0.0.1", () => resolve(server.address().port));
});

/** `edit` changes the source of one file, for example to shorten a wait. */
export async function bundle(entry, format, edit) {
  const result = await build({
    entryPoints: [entry], bundle: true, format, write: false, outdir: "out", loader: { ".css": "empty" },
    plugins: [{
      name: "openclaw-stub",
      setup(b) {
        b.onResolve({ filter: /^openclaw\// }, () => ({ path: "openclaw", namespace: "stub" }));
        b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: SDK_STUB }));
        if (edit) b.onLoad({ filter: edit.file }, ({ path }) => ({ contents: edit.change(readFileSync(path, "utf8")), loader: "ts" }));
      },
    }],
  });
  return result.outputFiles[0].text;
}

/** `startSession` answers the SDK's request for a session with `{ status, body }`. */
export async function startAnam(startSession, onSocket) {
  const dir = mkdtempSync(join(tmpdir(), "anam-test-"));
  const [key, cert] = [join(dir, "key.pem"), join(dir, "cert.pem")];
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=anam.test"], { stdio: "ignore" });
  const options = { key: readFileSync(key), cert: readFileSync(cert) };
  rmSync(dir, { recursive: true });
  const server = createTls(options, (request, response) => {
    // The browser asks first with OPTIONS, which must not count as a session.
    const wanted = request.method === "POST" && request.url.includes("/engine/session");
    const { status, body } = wanted ? startSession() : { status: 200, body: {} };
    response.writeHead(status, {
      "Content-Type": "application/json", "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": request.headers["access-control-request-headers"] ?? "*",
    });
    response.end(JSON.stringify(body));
  });
  new WebSocketServer({ server }).on("connection", onSocket);
  const anamPort = await listen(server);
  return listen(anamProxy(anamPort));
}

export const sessionBody = (sessionId) => ({
  sessionId, engineHost: "connect.anam.ai", engineProtocol: "https", signallingEndpoint: "/ws",
  clientConfig: { heartbeatIntervalSeconds: 5, maxWsReconnectionAttempts: 5, iceServers: [] },
});

// Sends Anam's names to the fake and refuses every other host.
function anamProxy(anamPort) {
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

function callPageCsp() {
  const source = readFileSync("src/index.ts", "utf8").match(/const CALL_CSP = \[([\s\S]*?)\]\.join/)[1];
  return [...source.matchAll(/^\s*"(.*)",$/gm)].map((line) => line[1]).join("; ");
}

/** `files` maps more paths to `[type, body]`. */
export function panelSite({ page, panel, callPage, files = {} }) {
  const all = {
    "/": ["text/html", page],
    "/panel.js": ["text/javascript", panel],
    "/panel.css": ["text/css", readFileSync("src/control-ui.css")],
    "/bundle.js": ["text/javascript", callPage],
    "/plugins/anam-avatar/call": ["text/html", '<!doctype html><meta charset="utf-8"><body><script src="/bundle.js"></script>'],
    ...files,
  };
  return listen(createSite((request, response) => {
    const path = request.url.split("?")[0];
    if (!all[path]) { response.writeHead(404); return response.end(); }
    const [type, body] = all[path];
    response.writeHead(200, { "Content-Type": type, ...(path.endsWith("/call") ? { "Content-Security-Policy": callPageCsp() } : {}) });
    response.end(body);
  }));
}
