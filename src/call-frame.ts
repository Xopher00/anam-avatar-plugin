// Runs in an iframe with a CSP of its own, because the Control UI
// shell's CSP blocks the Anam SDK.
import { createClient, AnamEvent } from "@anam-ai/js-sdk";
import { createFrameController, type AnamClientLike, type FrameCommand } from "./call-logic.js";
import { VERSION } from "./version.js";

const COVER = "position:absolute;inset:0;width:100%;height:100%;object-fit:cover;opacity:0;transition:opacity .2s;pointer-events:none";

const video = document.createElement("video");
video.id = "anam-avatar-video";
video.autoplay = true;
video.playsInline = true;
video.style.cssText = "width:100%;height:100%;object-fit:cover;display:block";

const idleLoop = document.createElement("video");
idleLoop.muted = true;
idleLoop.loop = true;
idleLoop.playsInline = true;
idleLoop.preload = "auto";
idleLoop.style.cssText = COVER;
// Fallback: Anam has no idle loop for some avatars.
const lastPicture = document.createElement("canvas");
lastPicture.style.cssText = COVER;

const errorNote = document.createElement("output");
errorNote.setAttribute("aria-live", "polite");
errorNote.style.cssText = "position:absolute;inset:0;display:grid;place-items:center;color:#f5f5f7;font:16px system-ui;text-align:center;padding:24px";

document.documentElement.style.height = "100%";
document.body.style.cssText = "margin:0;height:100%;background:#101014;overflow:hidden";
// The idle loop has another shape than the live picture, so both fill one box.
const picture = document.createElement("div");
picture.append(video, lastPicture, idleLoop);
document.body.append(picture, errorNote);

function shapePicture(ratio: number) {
  picture.style.cssText = `position:absolute;inset:0;margin:auto;overflow:hidden;width:min(100vw, ${100 * ratio}vh);aspect-ratio:${ratio}`;
}
shapePicture(innerHeight > innerWidth ? 2 / 3 : 3 / 2);
video.addEventListener("resize", () => {
  if (video.videoWidth) shapePicture(video.videoWidth / video.videoHeight);
});

let sessionOnScreen = false;

// The parent records these at supply; the console here is inside an
// iframe nobody reads after the call.
let parentOrigin = "";
const log = (text: string) => {
  console.warn(`anam-avatar: ${text}`);
  if (parentOrigin) window.parent.postMessage({ type: "anam:log", message: text }, parentOrigin);
};

function playLoop() {
  if (sessionOnScreen || idleLoop.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
  idleLoop.style.opacity = "1";
  idleLoop.play().catch((error) => log(`idle video did not play: ${String(error)}`));
}

function coverSession() {
  if (sessionOnScreen && video.videoWidth) {
    lastPicture.width = video.videoWidth;
    lastPicture.height = video.videoHeight;
    lastPicture.getContext("2d")?.drawImage(video, 0, 0);
    lastPicture.style.opacity = "1";
  }
  sessionOnScreen = false;
  playLoop();
}

// What covered the gap, measured: a loop that is shown but does not advance is a frozen picture.
let gap = { from: 0, loopAt: 0, loopReady: 0, loopMovingMs: undefined as number | undefined };
const startGap = () => {
  gap = { from: Date.now(), loopAt: idleLoop.currentTime, loopReady: idleLoop.readyState, loopMovingMs: undefined };
};
idleLoop.addEventListener("emptied", () => { gap.loopAt = 0; });
idleLoop.addEventListener("timeupdate", () => {
  if (!sessionOnScreen && idleLoop.currentTime !== gap.loopAt) gap.loopMovingMs ??= Date.now() - gap.from;
});
function reportPicture() {
  const { loopMovingMs, loopReady } = gap;
  const frozen = lastPicture.style.opacity === "1" ? "frozen frame" : "none";
  // Not loopMovingMs: timeupdate comes up to 250 ms late, so a short gap can miss it.
  const cover = idleLoop.currentTime === gap.loopAt ? frozen : "moving loop";
  window.parent.postMessage({ type: "anam:picture", cover, loopMovingMs, loopReady }, parentOrigin);
}

idleLoop.addEventListener("loadeddata", playLoop);
video.addEventListener("playing", () => {
  if (!sessionOnScreen && parentOrigin) reportPicture();
  sessionOnScreen = true;
  lastPicture.style.opacity = "0";
  idleLoop.style.opacity = "0";
  idleLoop.pause();
});

// The parent runs on OpenClaw's sandbox origin, not ours: learn it from
// the first start. frame-ready carries nothing secret, so it goes to "*".

const frame = createFrameController({
  createClient: (token): AnamClientLike => createClient(token),
  events: AnamEvent,
  post: (message) => {
    if (message.type === "anam:error") errorNote.textContent = String(message.message);
    if (parentOrigin) window.parent.postMessage(message, parentOrigin);
  },
  videoId: video.id,
});

window.addEventListener("message", (event) => {
  if (event.source !== window.parent) return;
  if (parentOrigin && event.origin !== parentOrigin) return;
  const command = event.data as FrameCommand & { url?: string };
  if (command.type === "anam:idle-video" && command.url) {
    idleLoop.src = command.url;
    return;
  }
  if (command.type === "anam:start") {
    parentOrigin = event.origin;
    errorNote.textContent = "";
  }
  if (command.type === "anam:stop") startGap();
  if (command.type === "anam:start" || command.type === "anam:stop") coverSession();
  frame.handle(command).catch((error) => log(`${command.type} failed: ${String(error)}`));
});

window.parent.postMessage({ type: "anam:frame-ready", version: VERSION }, "*");
