import {
  AnamEvent, ClientError, ErrorCode, MessageRole, TalkMessageStreamState, createClient, type AnamClient, type Message, type MessageStreamEvent,
} from "@anam-ai/js-sdk";

export type AnamReport =
  | { type: "anam.ready"; sessionId: string }
  | { type: "anam.playing" }
  | { type: "anam.refused" }
  | { type: "anam.closed"; reason: string }
  | { type: "anam.speechStarted" }
  | { type: "anam.speechEnded" }
  | { type: "anam.heard"; text: string }
  | { type: "anam.speaks" }
  | { type: "anam.pauses" }
  | { type: "anam.interrupted" }
  | { type: "anam.spoken" }
  | { type: "anam.undelivered" }
  | { type: "anam.overtaken"; sessionId: string }
  | { type: "anam.warning"; text: string }
  | { type: "anam.microphone"; microphone: Microphone };

/** Neither one is set while the browser still asks the person. */
export interface Microphone { stream?: MediaStream; refused?: string }

type TalkStream = ReturnType<AnamClient["createTalkMessageStream"]>;
/** All the agent says to the same words. Each of its messages has a talk stream. */
interface Answer { text: string; spoken: number; quiet: boolean; complete: boolean; streams: TalkStream[] }

const SILENCED = [TalkMessageStreamState.INTERRUPTED, TalkMessageStreamState.DELIVERY_FAILED];
const NOTHING_SAID: Answer = { text: "", spoken: 0, quiet: true, complete: true, streams: [] };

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
  private answer = { ...NOTHING_SAID };
  /** User messages already reported. On the instance, not the client, so a session changeover cannot report them again. */
  private reported = new Set<string>();
  private video!: HTMLVideoElement;

  constructor(private report: (event: AnamReport) => void) {}

  showIn(video: HTMLVideoElement) {
    this.video = video;
    video.addEventListener("loadedmetadata", () => void this.play());
    // Not the SDK's VIDEO_PLAY_STARTED: that is the first frame, which a browser shows of a paused video too.
    video.addEventListener("playing", () => { if (this.client) this.report({ type: "anam.playing" }); });
  }

  /** Without any tap on the page, for example after a reload, a browser refuses a video with sound. */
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
    if (this.client === client) return;
    // Hung up while it connected: at that moment the SDK had nothing to stop yet.
    const sessionId = client.getActiveSessionId();
    await client.stopStreaming();
    if (sessionId) this.report({ type: "anam.overtaken", sessionId });
  }

  /** Resolves when the old session is really closed; the SDK's CONNECTION_CLOSED comes before that. */
  async stop() {
    const { client } = this;
    this.client = undefined;
    this.ready = false;
    if (!this.silenced) this.answer.streams = [];
    await client?.stopStreaming();
  }

  mute(muted: boolean) {
    if (muted) this.client?.muteInputAudio();
    else this.client?.unmuteInputAudio();
  }

  startAnswer() {
    this.endMessage();
    this.answer = { ...NOTHING_SAID, complete: false, streams: [] };
  }

  say(piece: string) {
    if (this.silenced) return;
    this.answer.text += piece;
    if (this.ready) this.speak(piece);
  }

  /** At the start of a tool: Anam closes a stream after 15 s without text, and a tool can take longer. */
  endMessage() {
    const stream = this.answer.streams.at(-1);
    if (stream?.isActive()) void stream.endMessage();
  }

  completeAnswer() {
    this.answer.complete = true;
    this.endMessage();
    // Anam can have said the last message before the agent reports that its work is done.
    if (this.silenced || this.answer.quiet) this.report({ type: "anam.spoken" });
  }

  dropAnswer() {
    // Only while it speaks: an interruption on its way would stop the next answer.
    if (!this.answer.quiet && this.client?.isStreaming()) this.client.interruptPersona();
    this.answer = { ...NOTHING_SAID, streams: [] };
  }

  private get silenced() {
    return this.answer.streams.some((stream) => SILENCED.includes(stream.getState()));
  }

  private speak(text: string) {
    this.answer.quiet = false;
    let stream = this.answer.streams.at(-1);
    if (!stream?.isActive()) {
      stream = this.client!.createTalkMessageStream();
      this.answer.streams.push(stream);
    }
    // It rejects when Anam has just closed the stream, and the SDK reports that as an event too.
    stream.streamMessageChunk(text, false).catch(() => {});
  }

  private onReady(sessionId: string) {
    this.ready = true;
    this.report({ type: "anam.ready", sessionId });
    // The last session can have ended in the middle of this answer.
    const rest = this.silenced ? "" : unheard(this.answer.text, this.answer.spoken);
    Object.assign(this.answer, { text: rest, spoken: 0 });
    if (rest.trim()) this.speak(rest);
    if (this.answer.complete) this.completeAnswer();
  }

  private listen(client: AnamClient) {
    // A replaced session can still report for a moment.
    const mine = <A extends unknown[]>(handle: (...args: A) => void) => (...args: A) => {
      if (this.client === client) handle(...args);
    };
    client.addListener(AnamEvent.SESSION_READY, mine((id: string) => this.onReady(id)));
    client.addListener(AnamEvent.CONNECTION_CLOSED, mine((reason: string, details?: string) =>
      this.report({ type: "anam.closed", reason: details ? `${reason}: ${details}` : reason })));
    client.addListener(AnamEvent.SERVER_WARNING, mine((text: string) => this.report({ type: "anam.warning", text })));
    client.addListener(AnamEvent.USER_SPEECH_STARTED, mine(() => this.report({ type: "anam.speechStarted" })));
    client.addListener(AnamEvent.USER_SPEECH_ENDED, mine(() => this.report({ type: "anam.speechEnded" })));
    client.addListener(AnamEvent.MIC_PERMISSION_DENIED, mine((refused: string) =>
      this.report({ type: "anam.microphone", microphone: { refused } })));
    client.addListener(AnamEvent.INPUT_AUDIO_STREAM_STARTED, mine((stream: MediaStream) =>
      this.report({ type: "anam.microphone", microphone: { stream } })));
    // Both come late, when typed words may already have begun a new answer: its streams are not silenced.
    client.addListener(AnamEvent.TALK_STREAM_INTERRUPTED, mine(() => { if (this.silenced) this.report({ type: "anam.interrupted" }); }));
    client.addListener(AnamEvent.MESSAGE_DELIVERY_FAILED, mine(() => { if (this.silenced) this.report({ type: "anam.undelivered" }); }));
    // Anam's cookbook shape: the history event fires when a message is completed,
    // for the persona too, so only the newest unreported user message is a turn.
    // The SDK lists each piece of what a person said under the same id.
    client.addListener(AnamEvent.MESSAGE_HISTORY_UPDATED, mine((messages: Message[]) => {
      const pieces = new Map<string, string>();
      for (const { id, role, content } of messages) {
        if (role === MessageRole.USER && !this.reported.has(id)) pieces.set(id, (pieces.get(id) ?? "") + content);
      }
      const newest = [...pieces].at(-1);
      for (const id of pieces.keys()) this.reported.add(id);
      const text = newest?.[1].trim();
      if (text) this.report({ type: "anam.heard", text });
    }));
    client.addListener(AnamEvent.MESSAGE_STREAM_EVENT_RECEIVED, mine(({ role, content, endOfSpeech }: MessageStreamEvent) => {
      if (role !== MessageRole.PERSONA) return;
      this.answer.spoken += visible(content);
      // A stopped answer has no streams, and its last words can still arrive.
      if (content && this.answer.streams.length > 0 && !this.silenced) this.report({ type: "anam.speaks" });
      if (!endOfSpeech) return;
      this.answer.quiet = true;
      this.report({ type: this.answer.complete ? "anam.spoken" : "anam.pauses" });
    }));
  }
}
