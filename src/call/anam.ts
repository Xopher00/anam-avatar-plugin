import { AnamEvent, ClientError, ErrorCode, MessageRole, createClient, type AnamClient, type Message, type MessageStreamEvent } from "@anam-ai/js-sdk";

export type AnamReport =
  | { type: "anam.ready"; sessionId: string }
  | { type: "anam.playing" }
  | { type: "anam.refused" }
  | { type: "anam.closed"; reason: string }
  | { type: "anam.speechStarted" }
  | { type: "anam.speechEnded" }
  | { type: "anam.heard"; id: string; text: string }
  | { type: "anam.speaks" }
  | { type: "anam.interrupted" }
  | { type: "anam.spoken" }
  | { type: "anam.microphone"; microphone: Microphone };

/** Neither one is set while the browser still asks the person. */
export interface Microphone { stream?: MediaStream; refused?: string }

// Anam closes a talk stream after 15 s without text, for example during a slow tool.
const STREAM_GAP_MS = 12_000;

export const isConcurrencyRefusal = (error: unknown) =>
  error instanceof ClientError && error.code === ErrorCode.CLIENT_ERROR_CODE_MAX_CONCURRENT_SESSIONS_REACHED;

const visible = (text: string) => text.replace(/\s/g, "").length;

/** What is left of `text` after its first `spoken` visible characters. */
export function unheard(text: string, spoken: number): string {
  let seen = 0;
  for (let i = 0; i < text.length; i++) {
    if (seen >= spoken) return text.slice(i);
    if (/\S/.test(text[i]!)) seen++;
  }
  return "";
}

/** One Anam session at a time on one video element, and the answer it is speaking. */
export class Anam {
  private client: AnamClient | undefined;
  private ready = false;
  private stream: ReturnType<AnamClient["createTalkMessageStream"]> | undefined;
  private lastTextAt = 0;
  private answer = { text: "", spoken: 0, complete: false, dropped: true, streams: new Set<string>() };

  private video!: HTMLVideoElement;

  constructor(private report: (event: AnamReport) => void) {}

  showIn(video: HTMLVideoElement) {
    this.video = video;
    video.addEventListener("loadedmetadata", () => void this.play());
    video.addEventListener("playing", () => { if (this.client) this.report({ type: "anam.playing" }); });
  }

  /** A browser may refuse a video with sound until the person taps this page. */
  async play() {
    try {
      await this.video.play();
    } catch (error) {
      if ((error as Error).name === "NotAllowedError") this.report({ type: "anam.refused" });
    }
  }

  async start(token: string, muted: boolean) {
    const client = createClient(token);
    this.client = client;
    if (muted) client.muteInputAudio();
    this.listen(client);
    try {
      await client.streamToVideoElement(this.video.id);
    } catch (error) {
      if (this.client === client) this.client = undefined;
      throw error;
    }
  }

  /** Resolves when the old session is really closed; the SDK's CONNECTION_CLOSED comes before that. */
  async stop() {
    const { client } = this;
    this.client = undefined;
    this.ready = false;
    this.stream = undefined;
    await client?.stopStreaming();
  }

  mute(muted: boolean) {
    if (muted) this.client?.muteInputAudio();
    else this.client?.unmuteInputAudio();
  }

  startAnswer() {
    this.stream = undefined;
    this.answer = { text: "", spoken: 0, complete: false, dropped: false, streams: new Set() };
  }

  say(piece: string) {
    if (this.answer.dropped) return;
    this.answer.text += piece;
    if (this.ready) void this.speak(piece);
  }

  completeAnswer() {
    this.answer.complete = true;
    if (this.stream?.isActive()) void this.stream.endMessage();
    if (this.answer.dropped || !this.answer.text.trim()) this.report({ type: "anam.spoken" });
  }

  dropAnswer() {
    this.answer.dropped = true;
    if (this.ready) this.client?.interruptPersona();
  }

  private async speak(piece: string) {
    const old = this.stream;
    const usable = old?.isActive() && Date.now() - this.lastTextAt < STREAM_GAP_MS;
    this.lastTextAt = Date.now();
    if (!usable) {
      this.stream = this.client?.createTalkMessageStream();
      if (this.stream) this.answer.streams.add(this.stream.getCorrelationId());
      if (old?.isActive()) await old.endMessage();
    }
    await this.stream?.streamMessageChunk(piece, false);
  }

  private onReady(sessionId: string) {
    this.ready = true;
    this.report({ type: "anam.ready", sessionId });
    if (this.answer.dropped) return;
    // The last session ended in the middle of this answer.
    const rest = unheard(this.answer.text, this.answer.spoken);
    this.answer = { ...this.answer, text: rest, spoken: 0 };
    if (rest.trim()) {
      void this.speak(rest).then(() => { if (this.answer.complete) void this.stream?.endMessage(); });
    } else if (this.answer.complete) this.report({ type: "anam.spoken" });
  }

  private listen(client: AnamClient) {
    // A replaced session can still report for a moment.
    const mine = <A extends unknown[]>(handle: (...args: A) => void) => (...args: A) => {
      if (this.client === client) handle(...args);
    };
    const heard = new Set<string>();
    client.addListener(AnamEvent.SESSION_READY, mine((id: string) => this.onReady(id)));
    client.addListener(AnamEvent.CONNECTION_CLOSED, mine((reason: string, details?: string) =>
      this.report({ type: "anam.closed", reason: details ? `${reason}: ${details}` : reason })));
    client.addListener(AnamEvent.USER_SPEECH_STARTED, mine(() => this.report({ type: "anam.speechStarted" })));
    client.addListener(AnamEvent.USER_SPEECH_ENDED, mine(() => this.report({ type: "anam.speechEnded" })));
    client.addListener(AnamEvent.MIC_PERMISSION_DENIED, mine((refused: string) =>
      this.report({ type: "anam.microphone", microphone: { refused } })));
    client.addListener(AnamEvent.INPUT_AUDIO_STREAM_STARTED, mine((stream: MediaStream) =>
      this.report({ type: "anam.microphone", microphone: { stream } })));
    client.addListener(AnamEvent.TALK_STREAM_INTERRUPTED, mine((stream: string) => {
      // The report on an answer that typed words replaced comes after the new one has begun.
      if (!this.answer.streams.has(stream)) return;
      this.answer.dropped = true;
      this.report({ type: "anam.interrupted" });
    }));
    client.addListener(AnamEvent.MESSAGE_STREAM_EVENT_RECEIVED, mine(({ role, content, endOfSpeech }: MessageStreamEvent) => {
      if (role !== MessageRole.PERSONA) return;
      this.answer.spoken += visible(content);
      if (content) this.report({ type: "anam.speaks" });
      if (endOfSpeech && this.answer.complete) this.report({ type: "anam.spoken" });
    }));
    client.addListener(AnamEvent.MESSAGE_HISTORY_UPDATED, mine((messages: Message[]) => {
      // The SDK lists each piece of what a person said under the same id.
      const pieces = new Map<string, string>();
      for (const { id, role, content } of messages) {
        if (role === MessageRole.USER && !heard.has(id)) pieces.set(id, (pieces.get(id) ?? "") + content);
      }
      for (const [id, text] of pieces) {
        heard.add(id);
        if (text.trim()) this.report({ type: "anam.heard", id, text: text.trim() });
      }
    }));
  }
}
