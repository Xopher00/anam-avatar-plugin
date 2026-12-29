// No DOM and no SDK import: the Anam client is injected, so node:test
// can drive this with a fake one.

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

interface TalkStream {
  streamMessageChunk(text: string, endOfSpeech: boolean): Promise<void>;
  endMessage(): Promise<void>;
  isActive(): boolean;
}

export interface AnamClientLike {
  addListener(event: string, cb: (...args: never[]) => void): void;
  removeListener(event: string, cb: (...args: never[]) => void): void;
  streamToVideoElement(id: string): Promise<void>;
  stopStreaming(): Promise<void>;
  createTalkMessageStream(): TalkStream;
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
  MESSAGE_STREAM_EVENT_RECEIVED: string;
  TALK_STREAM_INTERRUPTED: string;
  MESSAGE_DELIVERY_FAILED: string;
}

export interface FrameCommand {
  type?: string;
  token?: string;
  session?: number;
  muted?: boolean;
  answer?: number;
  text?: string;
  end?: boolean;
}

interface HistoryMessage { id: string; role: string; content: string }

// Anam closes a talk stream after 15 s without text, for example during a slow tool.
const STREAM_GAP_MS = 12_000;

/** A piece is either the next part of the text or the whole text so far. */
function joinPiece(before = "", piece = ""): string {
  return piece.startsWith(before) ? piece : before + piece;
}

function errorText(error: unknown): string {
  const e = error as { message?: string; cause?: unknown; details?: { cause?: unknown } };
  const cause = e?.details?.cause ?? e?.cause;
  return `${String(e?.message ?? error)}${cause ? ` (${JSON.stringify(cause)})` : ""}`;
}

export function createFrameController(deps: {
  createClient: (token: string) => AnamClientLike;
  events: FrameEvents;
  post: (message: Record<string, unknown>) => void;
  videoId: string;
  now?: () => number;
}) {
  const now = deps.now ?? Date.now;
  let client: AnamClientLike | null = null;
  let startCount = 0;
  let listeners: Array<[string, (...args: never[]) => void]> = [];
  let stream: TalkStream | undefined;
  let lastTextAt = 0;
  let answer = 0;
  let interruptedAnswer: number | undefined;

  async function teardown() {
    const old = client;
    for (const [event, cb] of listeners) old?.removeListener(event, cb);
    client = null;
    listeners = [];
    stream = undefined;
    if (!old) return;
    await old.stopStreaming().catch(() => {});
    // Not the SDK's CONNECTION_CLOSED: on a stop it sends that before it closes anything.
    deps.post({ type: "anam:old-closed" });
  }

  function subscribe(target: AnamClientLike, post: (message: Record<string, unknown>) => void) {
    const listen = (event: string, cb: (...args: never[]) => void) => {
      listeners.push([event, cb]);
      target.addListener(event, cb);
    };
    // Keyed by message id, never by text: people repeat themselves.
    const forwarded = new Set<string>();
    const ev = deps.events;
    listen(ev.MESSAGE_HISTORY_UPDATED, (messages: HistoryMessage[]) => {
      post({ type: "anam:message-done" });
      // The SDK lists each piece of a user message under the same id.
      const texts = new Map<string, string>();
      for (const { id, role, content } of messages) {
        if (role === "user" && !forwarded.has(id)) texts.set(id, joinPiece(texts.get(id), content));
      }
      for (const [id, text] of texts) {
        forwarded.add(id);
        if (text.trim()) post({ type: "anam:user", text: text.trim() });
      }
    });
    listen(ev.SESSION_READY, (sessionId: string) => post({ type: "anam:connected", sessionId }));
    listen(ev.CONNECTION_CLOSED, (reason: string, details?: string) =>
      post({ type: "anam:closed", reason: details ? `${reason}: ${details}` : reason }));
    listen(ev.USER_SPEECH_STARTED, () => post({ type: "anam:speech-started" }));
    listen(ev.USER_SPEECH_ENDED, () => post({ type: "anam:speech-ended" }));
    const spoken = new Set<string>();
    listen(ev.MESSAGE_STREAM_EVENT_RECEIVED, ({ id, role }: { id: string; role: string }) => {
      if (role !== "persona" || spoken.has(id)) return;
      spoken.add(id);
      post({ type: "anam:persona-speaks" });
    });
    listen(ev.TALK_STREAM_INTERRUPTED, () => { interruptedAnswer = answer; });
    listen(ev.MESSAGE_DELIVERY_FAILED, () => post({ type: "anam:not-delivered" }));
  }

  async function start({ token = "", session, muted }: FrameCommand) {
    const mine = ++startCount;
    await teardown();
    // Stopped or restarted while the old client shut down.
    if (mine !== startCount) return;
    // The panel ignores what a replaced session still says.
    const post = (message: Record<string, unknown>) => deps.post({ ...message, session });
    try {
      const next = deps.createClient(token);
      client = next;
      // Before streaming, so a muted caller is never heard.
      if (muted) next.muteInputAudio();
      subscribe(next, post);
      await next.streamToVideoElement(deps.videoId);
      // Overtaken while connecting: the teardown then had nothing to close yet.
      if (mine !== startCount) await next.stopStreaming().catch(() => {});
    } catch (error) {
      if (mine === startCount) post({ type: "anam:error", message: errorText(error), code: (error as { code?: string }).code });
    }
  }

  async function talk(command: FrameCommand) {
    if (!client || command.answer === interruptedAnswer) return;
    answer = command.answer ?? 0;
    if (command.text) {
      const old = stream;
      const usable = old?.isActive() && now() - lastTextAt < STREAM_GAP_MS;
      const current = usable ? old! : client.createTalkMessageStream();
      stream = current;
      lastTextAt = now();
      if (!usable && old?.isActive()) await old.endMessage();
      await current.streamMessageChunk(command.text, false);
    }
    if (command.end && stream?.isActive()) await stream.endMessage();
  }

  async function handle(command: FrameCommand) {
    switch (command.type) {
      case "anam:start": return start(command);
      case "anam:talk": return talk(command);
      case "anam:interrupt":
        interruptedAnswer = answer;
        return client?.interruptPersona();
      case "anam:mute": return client?.muteInputAudio();
      case "anam:unmute": return client?.unmuteInputAudio();
      case "anam:stop":
        startCount++;
        return teardown();
    }
  }

  return { handle };
}
