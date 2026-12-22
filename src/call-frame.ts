// Standalone call document, served by the plugin HTTP route and embedded
// as an iframe in the native Control UI page. It exists because the
// Control UI shell CSP (connect-src 'self' ws: wss: ... api.openai.com)
// blocks the Anam SDK's fetch to api.anam.ai; this document carries its
// own CSP allowing Anam. Token and replies arrive by postMessage from
// the authenticated parent page; nothing secret is served here.
import { createClient, AnamEvent } from "@anam-ai/js-sdk";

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

let client: ReturnType<typeof createClient> | null = null;
let stopping = false;
const seen = new Set<string>();

// The parent page runs on OpenClaw's sandbox origin, not ours.
// Learn it from the first anam:start; frame-ready carries nothing
// secret, so it alone goes to "*".
let parentOrigin = "";
function post(message: Record<string, unknown>) {
  if (parentOrigin) window.parent.postMessage(message, parentOrigin);
}

window.addEventListener("message", async (event) => {
  if (event.source !== window.parent) return;
  if (parentOrigin && event.origin !== parentOrigin) return;
  const data = event.data as { type?: string; token?: string; text?: string };
  try {
    if (data.type === "anam:start" && data.token) {
      parentOrigin = event.origin;
      status.textContent = "Connecting…";
      client = createClient(data.token);
      client.addListener(AnamEvent.MESSAGE_HISTORY_UPDATED, (messages: any[]) => {
        const last = messages[messages.length - 1];
        if (!last || last.role !== "user" || seen.has(last.id)) return;
        seen.add(last.id);
        post({ type: "anam:user", id: last.id, text: last.content });
      });
      client.addListener(AnamEvent.SESSION_READY, () => {
        status.textContent = "";
        post({ type: "anam:connected" });
      });
      client.addListener(AnamEvent.CONNECTION_CLOSED, () => { if (!stopping) post({ type: "anam:ended" }); });
      await client.streamToVideoElement(video.id);
    } else if (data.type === "anam:talk" && data.text) {
      await client?.talk(data.text);
    } else if (data.type === "anam:mute") {
      client?.muteInputAudio();
    } else if (data.type === "anam:unmute") {
      client?.unmuteInputAudio();
    } else if (data.type === "anam:stop") {
      stopping = true;
      await client?.stopStreaming().catch(() => {});
      client = null;
    }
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
