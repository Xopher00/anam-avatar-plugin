// No DOM and no SDK import: the Anam client is injected, so node:test
// can drive this with a fake one.

export const IDLE_MS = 300_000;

// SDK 4.30.1 has no persona-speech event, so text sent to a talk
// stream and its interruption are the persona-side signals.
const ACTIVITY_TYPES = new Set([
  "anam:speech-started",
  "anam:speech-ended",
  "anam:talk-sent",
  "anam:interrupted",
  "anam:user",
  "anam:history",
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

export function isSessionChangedError(error: unknown): boolean {
  const text = String((error as { message?: string })?.message ?? error);
  return /session[^.]{0,60}(changed|stale|mismatch|superseded|replaced)|writer|admission/i.test(text);
}

export interface AssistantEventData {
  text?: string;
  delta?: string;
  itemId?: string;
}

// OpenClaw's assistant events carry the whole text so far, the newest
// part, or both. Returns only what has not been returned before.
export class ReplyText {
  private seen = "";
  private itemId: string | undefined;

  next(data: AssistantEventData): string {
    if (typeof data.text !== "string") {
      this.seen += data.delta ?? "";
      return data.delta ?? "";
    }
    const before = this.seen;
    const sameItem = data.itemId === this.itemId;
    this.seen = data.text;
    this.itemId = data.itemId;
    if (data.text.startsWith(before)) return data.text.slice(before.length);
    // A rewrite of text already spoken is not spoken again.
    return sameItem ? "" : `\n${data.text}`;
  }
}

const MAX_HELD_WORD = 40;

// OpenClaw reply text can carry [[tts:...]] directives and bare
// voice ids (en-US-MichelleNeural was spoken aloud on 2026-12-22);
// they are settings, not words. They can arrive split across
// pieces, so an unfinished word or tag waits for the next piece.
// This filter is the boundary that keeps them out of Anam's voice.
export class SpeechFilter {
  private held = "";

  push(piece: string): string {
    this.held += piece;
    const tag = this.held.replace(/\[\[[^\]]*\]\]/g, (m) => " ".repeat(m.length)).indexOf("[[");
    let cut = tag === -1 ? this.held.length : tag;
    const word = /\S+$/.exec(this.held.slice(0, cut));
    // A word closed by sentence punctuation cannot grow into a voice
    // id or tag, so it need not wait for the next piece.
    if (word && word[0].length <= MAX_HELD_WORD && !/[.!?…]["'”’)]?$/.test(word[0])) cut = word.index;
    const out = this.held.slice(0, cut);
    this.held = this.held.slice(cut);
    return speechText(out);
  }

  flush(): string {
    const out = this.held;
    this.held = "";
    return speechText(out);
  }
}

export function speechText(text: string): string {
  return text
    .replace(/\[\[[^\]]*\]\]/g, " ")
    .replace(/\b[a-z]{2}-[A-Z]{2}-[A-Za-z]+Neural\b/g, " ")
    .replace(/ {2,}/g, " ");
}

export interface Clock {
  now(): number;
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

/** One pending timer per name; arming a name again replaces it. */
export class Timers {
  private pending = new Map<string, unknown>();
  constructor(private clock: Clock) {}
  arm(name: string, ms: number, fn: () => void) {
    this.disarm(name);
    this.pending.set(name, this.clock.set(() => {
      this.pending.delete(name);
      fn();
    }, ms));
  }
  disarm(name: string) {
    if (this.pending.has(name)) this.clock.clear(this.pending.get(name));
    this.pending.delete(name);
  }
  disarmAll() {
    for (const name of [...this.pending.keys()]) this.disarm(name);
  }
}

export class IdleTimer {
  private handle: unknown;
  private deadline = 0;
  constructor(
    private ms: number,
    private onFire: () => void,
    private clock: Clock,
  ) {}
  arm() {
    this.cancel();
    this.deadline = this.clock.now() + this.ms;
    this.handle = this.clock.set(() => {
      this.handle = undefined;
      this.onFire();
    }, this.ms);
  }
  reset() {
    if (this.handle !== undefined) this.arm();
  }
  cancel() {
    if (this.handle !== undefined) this.clock.clear(this.handle);
    this.handle = undefined;
  }
  remainingMs(): number {
    return this.handle === undefined ? 0 : Math.max(0, this.deadline - this.clock.now());
  }
}

export interface TalkStreamLike {
  streamMessageChunk(text: string, endOfSpeech: boolean): Promise<void>;
  endMessage(): Promise<void>;
  getCorrelationId(): string;
  isActive(): boolean;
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
  MESSAGE_STREAM_EVENT_RECEIVED: string;
  SESSION_READY: string;
  CONNECTION_CLOSED: string;
  USER_SPEECH_STARTED: string;
  USER_SPEECH_ENDED: string;
  TALK_STREAM_INTERRUPTED: string;
  MESSAGE_DELIVERY_FAILED: string;
}

export interface FrameCommand {
  type?: string;
  token?: string;
  session?: number;
  muted?: boolean;
  turnId?: string;
  text?: string;
}

type Post = (message: Record<string, unknown>) => void;
interface HistoryMessage { id: string; role: string; content: string }
interface StreamEvent extends HistoryMessage { endOfSpeech: boolean }

/** A piece is either the next part of the text or the whole text so far. */
function joinPiece(before = "", piece = ""): string {
  return piece.startsWith(before) ? piece : before + piece;
}

function errorText(error: unknown): string {
  const e = error as { message?: string; cause?: unknown; details?: { cause?: unknown } };
  const cause = e?.details?.cause ?? e?.cause;
  return `${String(e?.message ?? error)}${cause ? ` (${JSON.stringify(cause)})` : ""}`;
}

// Owns exactly one SDK client at a time. Every message it posts names
// its session, so the panel can ignore a replaced one.
export function createFrameController(deps: {
  createClient: (token: string) => AnamClientLike;
  events: FrameEvents;
  post: Post;
  videoId: string;
}) {
  let client: AnamClientLike | null = null;
  let session = 0;
  let startCount = 0;
  let listeners: Array<[string, (...args: never[]) => void]> = [];
  const openStreams = new Map<string, TalkStreamLike>();
  // An interruption can arrive after a stream ended, while it plays.
  const turnOfStream = new Map<string, string>();

  async function teardown() {
    const old = client;
    const oldListeners = listeners;
    client = null;
    listeners = [];
    openStreams.clear();
    turnOfStream.clear();
    if (!old) return;
    for (const [event, cb] of oldListeners) old.removeListener(event, cb);
    await old.stopStreaming().catch(() => {});
  }

  function dropStream(correlationId: string, type: string, post: Post) {
    const turnId = turnOfStream.get(correlationId);
    if (!turnId) return;
    if (openStreams.get(turnId)?.getCorrelationId() === correlationId) openStreams.delete(turnId);
    post({ type, turnId });
  }

  function subscribe(target: AnamClientLike, post: Post) {
    // Keyed by message id, never by text: people repeat themselves.
    const forwarded = new Set<string>();
    const partialUser = new Map<string, string>();
    const forwardUser = (id: string, text: string) => {
      if (forwarded.has(id)) return;
      forwarded.add(id);
      post({ type: "anam:user", text });
    };
    const listen = (event: string, cb: (...args: never[]) => void) => {
      listeners.push([event, cb]);
      target.addListener(event, cb);
    };
    const ev = deps.events;
    listen(ev.MESSAGE_HISTORY_UPDATED, (messages: HistoryMessage[]) => {
      const last = messages[messages.length - 1];
      post({ type: "anam:history", lastRole: last?.role });
      // Every unseen user message, not only a trailing one: a persona
      // message in the same update must not swallow the user's turn.
      // The SDK lists each piece of a user message under the same id.
      const texts = new Map<string, string>();
      for (const { id, role, content } of messages) {
        if (role === "user") texts.set(id, joinPiece(texts.get(id), content));
      }
      for (const [id, text] of texts) forwardUser(id, text);
    });
    // The SDK emits this before the history update for the same message.
    listen(ev.MESSAGE_STREAM_EVENT_RECEIVED, ({ id, role, content, endOfSpeech }: StreamEvent) => {
      if (role !== "user") return;
      const text = joinPiece(partialUser.get(id), content);
      partialUser.set(id, text);
      if (!endOfSpeech) return;
      partialUser.delete(id);
      if (text) forwardUser(id, text);
    });
    listen(ev.SESSION_READY, (sessionId: string) => post({ type: "anam:connected", sessionId }));
    listen(ev.CONNECTION_CLOSED, (reason: string, details?: string) => post({ type: "anam:ended", reason, details }));
    listen(ev.USER_SPEECH_STARTED, () => post({ type: "anam:speech-started" }));
    listen(ev.USER_SPEECH_ENDED, () => post({ type: "anam:speech-ended" }));
    listen(ev.TALK_STREAM_INTERRUPTED, (correlationId: string) => dropStream(correlationId, "anam:interrupted", post));
    listen(ev.MESSAGE_DELIVERY_FAILED, (failure: { correlationId: string }) =>
      dropStream(failure.correlationId, "anam:delivery-failed", post));
  }

  async function start(command: FrameCommand) {
    const mine = ++startCount;
    await teardown();
    // Stopped or restarted while the old client shut down.
    if (mine !== startCount) return;
    session = command.session ?? 0;
    const own = session;
    const post: Post = (message) => deps.post({ ...message, session: own });
    try {
      const next = deps.createClient(command.token!);
      client = next;
      // Before streaming, so a muted caller is never heard.
      if (command.muted) next.muteInputAudio();
      subscribe(next, post);
      await next.streamToVideoElement(deps.videoId);
      // Overtaken while connecting: the teardown then had nothing to close yet.
      if (mine !== startCount) await next.stopStreaming().catch(() => {});
    } catch (error) {
      if (mine === startCount) post({ type: "anam:error", message: errorText(error) });
    }
  }

  async function say(turnId: string, text: string) {
    const own = session;
    try {
      if (!client) throw new Error("no session");
      let stream = openStreams.get(turnId);
      if (!stream?.isActive()) {
        stream = client.createTalkMessageStream();
        openStreams.set(turnId, stream);
        turnOfStream.set(stream.getCorrelationId(), turnId);
      }
      await stream.streamMessageChunk(text, false);
      deps.post({ type: "anam:talk-sent", turnId, session: own });
    } catch (error) {
      openStreams.delete(turnId);
      deps.post({ type: "anam:delivery-failed", turnId, message: errorText(error), session: own });
    }
  }

  async function endSpeech(turnId: string) {
    const stream = openStreams.get(turnId);
    openStreams.delete(turnId);
    if (stream?.isActive()) await stream.endMessage();
  }

  async function handle(command: FrameCommand) {
    switch (command.type) {
      case "anam:start":
        if (command.token) await start(command);
        break;
      case "anam:talk-chunk":
        if (command.turnId && command.text) await say(command.turnId, command.text);
        break;
      case "anam:talk-end":
        if (command.turnId) await endSpeech(command.turnId);
        break;
      case "anam:interrupt":
        openStreams.clear();
        client?.interruptPersona();
        break;
      case "anam:mute":
        client?.muteInputAudio();
        break;
      case "anam:unmute":
        client?.unmuteInputAudio();
        break;
      case "anam:stop":
        startCount++;
        await teardown();
        break;
    }
  }

  return { handle };
}
