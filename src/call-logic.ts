// Pure call logic shared by the frame, the panel and the plugin
// server. No DOM, no SDK import: the Anam client and its event names
// are injected, so node:test can drive this with a fake client.
// The SDK owns call state, speech, interruption, delivery and
// history; everything here is forwarding, concatenation or timing.

export interface HistoryMessage {
  id?: string;
  role: string;
  content: string;
  interrupted?: boolean;
}

export interface HistorySegment {
  sessionId: string;
  messages: HistoryMessage[];
}

export const IDLE_MS = 300_000;

// The plan cap ends a session as a NORMAL close (Anam: a session
// reaching its length limit "shows as a normal end"), and an
// account switch as SERVER_CLOSED. Both earn a remint, but only
// once the session actually ran: a NORMAL/SERVER close seconds
// after connect is a failed start, and reminting it would loop
// burning pooled minutes. Mic/WebRTC/signalling closes end it.
export const REMINT_MIN_SESSION_MS = 60_000;
export function shouldRemint(reason: unknown, sessionAgeMs = 0, details?: unknown): boolean {
  if (typeof details === "string" && /maximum length|max.*session|session.*limit/i.test(details)) return true;
  if (typeof reason !== "string") return false;
  if (!reason.includes("SERVER_CLOSED") && !reason.endsWith("_NORMAL")) return false;
  return sessionAgeMs >= REMINT_MIN_SESSION_MS;
}

// Speech text must never carry gateway TTS plumbing: voice ids
// (voice-id) and [[directive]] tags are config, not
// words. Anam speaks exactly what it is given.
export function speechText(text: string): string {
  const clean = text
    .replace(/\[\[[^\]]*\]\]/g, " ")
    .replace(/\b[a-z]{2}-[A-Z]{2}-[A-Za-z]+Neural\b/g, " ")
    .replace(/ {2,}/g, " ");
  return clean.trim() ? clean : "";
}

// One voice turn at a time, latest speech wins. STT messages that
// arrive while a turn runs are merged into ONE next turn, never
// churned through the session one by one. Interruption cancels
// the active turn and drops everything queued behind it: queued
// fragments are stale the moment the owner speaks over the agent.
export class TurnGate {
  private activeId: string | null = null;
  private pending: string[] = [];
  private cancelled = new Set<string>();

  submit(id: string, text: string): "start" | "queued" {
    if (this.activeId) {
      this.pending.push(text);
      return "queued";
    }
    this.activeId = id;
    return "start";
  }

  // Merged queued text for the next turn, or null. The caller
  // submits it under a fresh id.
  finish(id: string): string | null {
    if (this.activeId === id) this.activeId = null;
    this.cancelled.delete(id);
    if (!this.pending.length) return null;
    const merged = this.pending.join("\n");
    this.pending = [];
    return merged;
  }

  // Returns the cancelled turn id, or null when idle. Queued
  // STT is dropped, not merged: it predates the interruption.
  interrupt(): string | null {
    const id = this.activeId;
    if (id) this.cancelled.add(id);
    this.pending = [];
    return id;
  }

  isCancelled(id: string): boolean {
    return this.cancelled.has(id);
  }

  get active(): string | null {
    return this.activeId;
  }
}

// Idle resets only on SDK speech events and talk-stream activity.
// There is no persona-speech event in SDK 4.30.1, so talk sending
// and talk interruption are the persona-side signals.
const ACTIVITY_TYPES = new Set([
  "anam:speech-started",
  "anam:speech-ended",
  "anam:talk-started",
  "anam:talk-sent",
  "anam:interrupted",
]);
export function isSpeechActivity(type: unknown): boolean {
  return typeof type === "string" && ACTIVITY_TYPES.has(type);
}

export function formatDuration(totalSec: number): string {
  const sec = Math.max(0, Math.round(totalSec));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m ? `${m}m ${String(s).padStart(2, "0")}s` : `${s}s`;
}

export function formatClock(ms: number): string {
  const sec = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}

// History resets per Anam session; segments concatenate in order.
// No dedupe by id: ids may repeat across sessions.
export function formatTranscript(segments: HistorySegment[], manLabel: string): string {
  const lines: string[] = [];
  for (const segment of segments) {
    for (const message of segment.messages) {
      const who = message.role === "user" ? "You" : manLabel;
      const cut = message.interrupted ? " [interrupted]" : "";
      if (message.content?.trim()) lines.push(`${who}: ${message.content.trim()}${cut}`);
    }
  }
  return lines.join("\n");
}

export function formatHandover(input: {
  manLabel: string;
  durationSec: number;
  reason: string;
  segments: HistorySegment[];
  maxChars?: number;
}): string {
  const ids = input.segments.map((s) => s.sessionId).filter(Boolean);
  const head =
    `Video call with ${input.manLabel}, ${formatDuration(input.durationSec)}, ` +
    `ended ${input.reason}.` +
    (ids.length ? ` Anam session${ids.length > 1 ? "s" : ""}: ${ids.join(", ")}.` : "");
  const transcript = formatTranscript(input.segments, input.manLabel);
  const full = transcript ? `${head}\n${transcript}` : `${head}\n(no transcript captured)`;
  const max = input.maxChars ?? 10_000;
  return full.length > max ? `${full.slice(0, max)}\n[transcript truncated]` : full;
}

// OpenClaw rejects a turn when the session changed under it
// (/reset, /new, writer admission). One re-lookup + retry is ours.
export function isSessionChangedError(error: unknown): boolean {
  const text = String((error as { message?: string })?.message ?? error);
  return /session[^.]{0,60}(changed|stale|mismatch|superseded|replaced)|writer|admission/i.test(text);
}

// One re-send, only for a reply whose delivery failed while a
// remint was in flight. Not a queue: at most one text is held,
// and only until the next session is ready.
export class ResendOnce {
  private lastTalk = "";
  private pending: string | null = null;
  private usedForLastTalk = false;

  noteTalk(text: string) {
    this.lastTalk = text;
    this.usedForLastTalk = false;
  }

  // Returns true when a re-send was armed.
  deliveryFailed(duringRemint: boolean): boolean {
    if (!duringRemint || !this.lastTalk || this.usedForLastTalk || this.pending) return false;
    this.pending = this.lastTalk;
    this.usedForLastTalk = true;
    return true;
  }

  // Text to speak on the new session, exactly once.
  takeForNewSession(): string | null {
    const text = this.pending;
    this.pending = null;
    return text;
  }

  clear() {
    this.lastTalk = "";
    this.pending = null;
    this.usedForLastTalk = false;
  }
}

// Idle countdown with injectable timers for tests. reset() is the
// only re-arm; callers reset it on speech activity alone.
export class IdleTimer {
  private handle: unknown;
  private deadline = 0;
  constructor(
    private ms: number,
    private onFire: () => void,
    private setTimer: (fn: () => void, ms: number) => unknown = (fn, t) => setTimeout(fn, t),
    private clearTimer: (h: unknown) => void = (h) => clearTimeout(h as never),
    private now: () => number = () => Date.now(),
  ) {}
  arm() {
    this.cancel();
    this.deadline = this.now() + this.ms;
    this.handle = this.setTimer(() => {
      this.handle = undefined;
      this.onFire();
    }, this.ms);
  }
  reset() {
    if (this.handle !== undefined) this.arm();
  }
  cancel() {
    if (this.handle !== undefined) this.clearTimer(this.handle);
    this.handle = undefined;
    this.deadline = 0;
  }
  get armed() {
    return this.handle !== undefined;
  }
  remainingMs(): number {
    return this.armed ? Math.max(0, this.deadline - this.now()) : 0;
  }
}

// --- Frame controller -------------------------------------------------

export interface TalkStreamLike {
  streamMessageChunk(text: string, endOfSpeech: boolean): Promise<void>;
  endMessage(): Promise<void>;
}

export interface AnamClientLike {
  addListener(event: string, cb: (...args: never[]) => void): void;
  removeListener(event: string, cb: (...args: never[]) => void): void;
  streamToVideoElement(id: string): Promise<void>;
  stopStreaming(): Promise<void>;
  createTalkMessageStream(): TalkStreamLike;
  interruptPersona(): void;
  muteInputAudio(): void;
  unmuteInputAudio(): void;
}

export interface FrameEvents {
  MESSAGE_HISTORY_UPDATED: string;
  SESSION_READY: string;
  CONNECTION_CLOSED: string;
  USER_SPEECH_STARTED: string;
  USER_SPEECH_ENDED: string;
  TALK_STREAM_INTERRUPTED: string;
  MESSAGE_DELIVERY_FAILED: string;
}

type Post = (message: Record<string, unknown>) => void;

// Owns exactly one SDK client at a time. Starting again tears the
// old client down first (removeListener + stopStreaming), so a
// stale client can emit nothing we still hear. No stopping flag:
// owner stop tears down and reports; there is no survivor.
export function createFrameController(deps: {
  createClient: (token: string) => AnamClientLike;
  events: FrameEvents;
  post: Post;
  videoId: string;
  onStatus?: (text: string) => void;
}) {
  let client: AnamClientLike | null = null;
  let listeners: Array<[string, (...args: never[]) => void]> = [];
  let seenUser = new Set<string>();

  async function teardown() {
    const old = client;
    const oldListeners = listeners;
    client = null;
    listeners = [];
    if (!old) return;
    for (const [event, cb] of oldListeners) {
      try { old.removeListener(event, cb); } catch { /* already gone */ }
    }
    await old.stopStreaming().catch(() => {});
  }

  const talkStreams = new Map<string, TalkStreamLike>();

  // Barge-in is the SDK's job: interruptPersona() cuts persona
  // speech now. Local talk streams are dropped so no later chunk
  // of the interrupted reply can restart speech on its own.
  function interruptSpeech() {
    talkStreams.clear();
    try { client?.interruptPersona(); } catch { /* not streaming */ }
  }

  function listen(event: string, cb: (...args: never[]) => void) {
    listeners.push([event, cb]);
    client!.addListener(event, cb);
  }

  async function start(token: string) {
    await teardown();
    seenUser = new Set();
    deps.onStatus?.("Connecting…");
    client = deps.createClient(token);
    const ev = deps.events;
    listen(ev.MESSAGE_HISTORY_UPDATED, ((messages: HistoryMessage[]) => {
      deps.post({ type: "anam:history", messages });
      const last = messages[messages.length - 1];
      if (!last || last.role !== "user") return;
      const key = last.id ?? `${messages.length}:${last.content}`;
      if (seenUser.has(key)) return;
      seenUser.add(key);
      deps.post({ type: "anam:user", id: last.id, text: last.content });
    }) as never);
    listen(ev.SESSION_READY, ((sessionId: string) => {
      deps.onStatus?.("");
      deps.post({ type: "anam:connected", sessionId });
    }) as never);
    listen(ev.CONNECTION_CLOSED, ((reason: string, details?: string) => {
      deps.post({ type: "anam:ended", reason, details });
    }) as never);
    listen(ev.USER_SPEECH_STARTED, ((correlationId: string) => {
      interruptSpeech();
      deps.post({ type: "anam:speech-started", correlationId });
    }) as never);
    listen(ev.USER_SPEECH_ENDED, ((correlationId: string) => {
      deps.post({ type: "anam:speech-ended", correlationId });
    }) as never);
    listen(ev.TALK_STREAM_INTERRUPTED, ((correlationId: string) => {
      talkStreams.clear();
      deps.post({ type: "anam:interrupted", correlationId });
    }) as never);
    listen(ev.MESSAGE_DELIVERY_FAILED, ((failure: unknown) => {
      deps.post({ type: "anam:delivery-failed", failure });
    }) as never);
    await client.streamToVideoElement(deps.videoId);
  }

  async function talkChunk(turnId: string, text: string, end: boolean) {
    if (!client) {
      deps.post({ type: "anam:delivery-failed", failure: { reason: "no-session" }, text });
      return;
    }
    deps.post({ type: "anam:talk-started", text });
    try {
      let stream = talkStreams.get(turnId);
      if (!stream) {
        stream = client.createTalkMessageStream();
        talkStreams.set(turnId, stream);
      }
      if (text) await stream.streamMessageChunk(text, false);
      if (end) {
        talkStreams.delete(turnId);
        await stream.endMessage();
      }
      deps.post({ type: "anam:talk-sent", text });
    } catch (error) {
      talkStreams.delete(turnId);
      deps.post({
        type: "anam:delivery-failed",
        failure: { reason: String((error as { message?: string })?.message ?? error) },
        text,
      });
    }
  }
  async function talk(text: string) {
    await talkChunk("single", text, true);
  }

  async function handle(data: { type?: string; token?: string; text?: string; turnId?: string; end?: boolean }) {
    if (data.type === "anam:start" && data.token) {
      talkStreams.clear();
      await start(data.token);
    } else if (data.type === "anam:talk-chunk" && data.text) {
      await talkChunk(data.turnId ?? "single", data.text, data.end === true);
    } else if (data.type === "anam:talk-end") {
      await talkChunk(data.turnId ?? "single", "", true);
    } else if (data.type === "anam:talk" && data.text) {
      await talk(data.text);
    } else if (data.type === "anam:interrupt") {
      interruptSpeech();
    } else if (data.type === "anam:mute") {
      client?.muteInputAudio();
    } else if (data.type === "anam:unmute") {
      client?.unmuteInputAudio();
    } else if (data.type === "anam:stop") {
      await teardown();
      deps.post({ type: "anam:stopped", reason: "owner" });
    }
  }

  return { handle, teardown, get hasClient() { return client !== null; } };
}
