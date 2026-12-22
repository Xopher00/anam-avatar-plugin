// Standalone call document, served by the plugin HTTP route and embedded
// as an iframe in the native Control UI page. It exists because the
// Control UI shell CSP (connect-src 'self' ws: wss: ... api.openai.com)
// blocks the Anam SDK's fetch to api.anam.ai; this document carries its
// own CSP allowing Anam. Token and replies arrive by postMessage from
// the authenticated parent page; nothing secret is served here.
//
// This file is only the document shell. Client lifecycle, talk
// streams and SDK event forwarding live in call-logic.ts, where
// node:test drives them with a fake client.
import { createClient, AnamEvent } from "@anam-ai/js-sdk";
import { createFrameController, type AnamClientLike } from "./call-logic.js";

const video = document.createElement("video");
video.id = "anam-avatar-video";
video.autoplay = true;
video.playsInline = true;
document.documentElement.style.height = "100%";
document.body.style.cssText = "margin:0;height:100%;background:#101014;overflow:hidden";
video.style.cssText = "width:100%;height:100%;object-fit:cover;display:block";
const status = document.createElement("output");
status.setAttribute("aria-live", "polite");
status.style.cssText = "position:absolute;inset:0;display:grid;place-items:center;color:#f5f5f7;font:16px system-ui;text-align:center;padding:24px";
document.body.append(video, status);

// The parent page runs on OpenClaw's sandbox origin, not ours.
// Learn it from the first anam:start; frame-ready carries nothing
// secret, so it alone goes to "*".
let parentOrigin = "";
function post(message: Record<string, unknown>) {
  if (parentOrigin) window.parent.postMessage(message, parentOrigin);
}

const frame = createFrameController({
  createClient: (token) => createClient(token) as unknown as AnamClientLike,
  events: AnamEvent,
  post,
  videoId: video.id,
  onStatus: (text) => { status.textContent = text; },
});

window.addEventListener("message", async (event) => {
  if (event.source !== window.parent) return;
  if (parentOrigin && event.origin !== parentOrigin) return;
  const data = event.data as { type?: string; token?: string; text?: string };
  if (data.type === "anam:start") parentOrigin = event.origin;
  try {
    await frame.handle(data);
  } catch (error) {
    const message =
      String(error) +
      " :: " +
      JSON.stringify((error as any)?.details?.cause ?? (error as any)?.cause ?? "");
    status.textContent = message;
    post({ type: "anam:error", message });
  }
});

window.parent.postMessage({ type: "anam:frame-ready" }, "*");
