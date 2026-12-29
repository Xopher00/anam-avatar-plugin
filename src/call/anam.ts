import {
  AnamEvent, ClientError, ErrorCode, MessageRole, createClient, type AnamClient, type Message, type MessageStreamEvent,
} from "@anam-ai/js-sdk";
import {
  belongsTo, markStream, newDeliveryRecord, recordConfirmed, recordRemainder, recordSent, recordSpoken,
  recordStream, recordText, streamOf, unconfirmedTail, type DeliveryRecord,
} from "./delivery-record.ts";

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
  | { type: "anam.noChannel" }
  | { type: "anam.overtaken"; sessionId: string }
  | { type: "anam.warning"; text: string }
  | { type: "anam.microphone"; microphone: Microphone };

/** Neither one is set while the browser still asks the person. */
export interface Microphone { stream?: MediaStream; refused?: string }

type TalkStream = ReturnType<AnamClient["createTalkMessageStream"]>;

/** How long a session may go without its data channel before the call ends. */
const CHANNEL_WAIT_MS = 15_000;
/** A delivery failure makes the SDK replace its signalling socket; a resend
 * written at once goes to the dying socket and fails with it. Wait for the
 * new socket, as Anam's own resend guidance says. */
const RESEND_WAIT_MS = 500; // Anam's resend example: sleep 0.5s before the first attempt.

export const isConcurrencyRefusal = (error: unknown) =>
  error instanceof ClientError && error.code === ErrorCode.CLIENT_ERROR_CODE_MAX_CONCURRENT_SESSIONS_REACHED;

/** One Anam session at a time on one video element, and the answer it is speaking. */
export class Anam {
  private client: AnamClient | undefined;
  private ready = false;
  /** The data channel carries interrupts; anything sent before it opens is dropped. */
  private channelOpen = false;
  private channelTimer: ReturnType<typeof setTimeout> | undefined;
  /** The delivery record of the answer being written and spoken. */
  private record: DeliveryRecord = newDeliveryRecord();
  /** Live talk streams of this session, by correlation id. */
  private streams = new Map<string, TalkStream>();
  /** The persona is not speaking right now. */
  private quiet = true;
  /** An interrupt for this record, waiting for the data channel. */
  private pendingInterrupt: DeliveryRecord | undefined;
  /** The changeover remainder of this record, waiting for the data channel. */
  private pendingRemainder: { record: DeliveryRecord; text: string } | undefined;
  /** One delivery-failure resend per answer, never a loop. */
  private resent = false;
  private resendTimer: ReturnType<typeof setTimeout> | undefined;
  /** User messages already reported. On the instance, not the client, so a session changeover cannot report them again. */
  private reported = new Set<string>();
  private video!: HTMLVideoElement;

  // makeClient is the test seam: Node tests drive a fake client at the SDK's
  // public surface instead of faking Anam's wire protocol in a browser.
  private report: (event: AnamReport) => void;
  private makeClient: (token: string) => AnamClient;
  constructor(report: (event: AnamReport) => void, makeClient: (token: string) => AnamClient = createClient) {
    this.report = report;
    this.makeClient = makeClient;
  }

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

  private connecting: AnamClient | undefined;

  async start(token: string, muted: boolean) {
    const client = this.makeClient(token);
    this.client = client;
    this.connecting = client;
    this.channelOpen = false;
    clearTimeout(this.channelTimer);
    // Interrupts and the changeover remainder ride the data channel. A session
    // whose channel never opens cannot be interrupted, so the call ends plainly.
    this.channelTimer = setTimeout(() => {
      if (this.client !== client || this.channelOpen) return;
      this.report({ type: "anam.warning", text: `the data channel did not open in ${CHANNEL_WAIT_MS}ms; ending the call` });
      this.report({ type: "anam.noChannel" });
    }, CHANNEL_WAIT_MS);
    if (muted) client.muteInputAudio();
    this.listen(client);
    try {
      await client.streamToVideoElement(this.video.id);
    } catch (error) {
      if (this.connecting === client) this.connecting = undefined;
      if (this.client === client) this.client = undefined;
      throw error;
    }
    if (this.connecting === client) this.connecting = undefined;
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
    this.channelOpen = false;
    clearTimeout(this.channelTimer);
    // The record stays: the next session speaks its remainder. Its streams are gone.
    this.streams.clear();
    this.pendingInterrupt = undefined;
    clearTimeout(this.resendTimer);
    // Still connecting: start() stops it when it lands; the SDK has nothing yet.
    if (client && this.connecting !== client) await client.stopStreaming();
  }

  mute(muted: boolean) {
    if (muted) this.client?.muteInputAudio();
    else this.client?.unmuteInputAudio();
  }

  startAnswer() {
    this.endMessage();
    this.record = newDeliveryRecord();
    this.quiet = true;
    this.resent = false;
    clearTimeout(this.resendTimer);
    // An interrupt still waiting would stop this answer instead of the last one.
    this.pendingInterrupt = undefined;
    this.pendingRemainder = undefined;
  }

  say(piece: string) {
    // Record first, before any gating: a failed or interrupted stream must
    // never make the agent's words vanish from the record.
    recordText(this.record, piece);
    if (this.record.dropped || !this.ready) return;
    // New words must not overtake a remainder still waiting for the channel.
    if (this.pendingRemainder?.record === this.record) {
      this.pendingRemainder.text += piece;
      return;
    }
    this.speak(piece);
  }

  /** At the start of a tool: Anam closes a stream after 15 s without text, and a tool can take longer. */
  endMessage() {
    const stream = this.liveStream();
    if (!stream) return;
    markStream(this.record, stream.getCorrelationId(), "ended");
    void stream.endMessage();
  }

  completeAnswer() {
    this.record.complete = true;
    this.endMessage();
    // Anam can have said the last message before the agent reports that its work is done.
    if (this.record.dropped || this.quiet) this.report({ type: "anam.spoken" });
  }

  dropAnswer() {
    this.record.dropped = true;
    this.pendingRemainder = undefined;
    clearTimeout(this.resendTimer);
    // Only while it speaks: an interruption on its way would stop the next answer.
    if (this.quiet || !this.client?.isStreaming()) return;
    if (this.channelOpen) this.client.interruptPersona();
    else this.pendingInterrupt = this.record;
  }

  /** The newest talk stream of this answer that can still take text. */
  private liveStream(): TalkStream | undefined {
    for (const stream of [...this.streams.values()].reverse()) {
      if (stream.isActive() && belongsTo(this.record, stream.getCorrelationId())) return stream;
    }
    return undefined;
  }

  private newStream(): TalkStream {
    const stream = this.client!.createTalkMessageStream();
    this.streams.set(stream.getCorrelationId(), stream);
    recordStream(this.record, stream.getCorrelationId());
    return stream;
  }

  private speak(text: string) {
    this.quiet = false;
    const stream = this.liveStream() ?? this.newStream();
    recordSent(this.record, stream.getCorrelationId(), text);
    // It rejects when Anam has just closed the stream, and the SDK reports that as an event too.
    stream.streamMessageChunk(text, false).catch(() => {});
  }

  private onReady(sessionId: string) {
    this.ready = true;
    this.report({ type: "anam.ready", sessionId });
    if (this.record.dropped) return;
    // The last session can have ended in the middle of this answer. What is
    // left starts at a sentence boundary: repeat a little, never gap.
    const rest = recordRemainder(this.record);
    const complete = this.record.complete;
    // A fresh record for what this session still has to say, plus whatever
    // the agent writes next. The old streams belong to the old session.
    this.record = newDeliveryRecord();
    this.record.complete = complete;
    this.resent = false;
    recordText(this.record, rest);
    if (!rest.trim()) {
      if (complete) this.completeAnswer();
      return;
    }
    // The remainder waits for the data channel, so an interrupt can stop it.
    if (this.channelOpen) this.speak(rest);
    else this.pendingRemainder = { record: this.record, text: rest };
    if (complete) this.completeAnswer();
  }

  private onChannelOpen() {
    this.channelOpen = true;
    clearTimeout(this.channelTimer);
    if (this.pendingInterrupt === this.record && this.record.dropped && !this.quiet) {
      this.client?.interruptPersona();
    }
    this.pendingInterrupt = undefined;
    const pending = this.pendingRemainder;
    this.pendingRemainder = undefined;
    if (pending && pending.record === this.record && !this.record.dropped && this.ready) {
      this.speak(pending.text);
      // Pieces the agent wrote while the channel was shut were spoken already:
      // the SDK queues talk chunks itself. Only the remainder waited.
      if (this.record.complete) this.completeAnswer();
    }
  }

  private onInterrupted(correlationId: string) {
    if (!belongsTo(this.record, correlationId)) return;
    markStream(this.record, correlationId, "interrupted");
    // Our own drop already told the machine; this is the user speaking over it.
    if (this.record.dropped) return;
    this.record.dropped = true;
    this.pendingRemainder = undefined;
    this.quiet = true;
    this.report({ type: "anam.interrupted" });
  }

  private onDeliveryFailed(correlationId: string) {
    if (!belongsTo(this.record, correlationId)) return;
    markStream(this.record, correlationId, "delivery-failed");
    if (this.record.dropped) return;
    const failed = streamOf(this.record, correlationId)!;
    // Only what was handed over and Anam never confirmed may repeat, and
    // never more than this stream carried.
    const tail = unconfirmedTail(this.record).slice(0, failed.sent.length - failed.confirmed.length);
    if (!tail.trim()) return;
    if (this.resent || !this.ready) {
      this.report({ type: "anam.undelivered" });
      return;
    }
    // One resend on a fresh stream, after the socket replacement. The
    // record's sent text already holds these words, so only the new
    // stream's own sent grows.
    this.resent = true;
    const record = this.record;
    this.resendTimer = setTimeout(() => {
      this.resendTimer = undefined;
      if (this.record !== record || record.dropped || !this.ready) return;
      const stream = this.newStream();
      streamOf(record, stream.getCorrelationId())!.sent = tail;
      this.quiet = false;
      stream.streamMessageChunk(tail, false).catch(() => {});
      if (record.complete) this.endMessage();
    }, RESEND_WAIT_MS);
  }

  private listen(client: AnamClient) {
    // A replaced session can still report for a moment.
    const mine = <A extends unknown[]>(handle: (...args: A) => void) => (...args: A) => {
      if (this.client === client) handle(...args);
    };
    client.addListener(AnamEvent.SESSION_READY, mine((id: string) => this.onReady(id)));
    client.addListener(AnamEvent.DATA_CHANNEL_OPEN, mine(() => this.onChannelOpen()));
    client.addListener(AnamEvent.CONNECTION_CLOSED, mine((reason: string, details?: string) =>
      this.report({ type: "anam.closed", reason: details ? `${reason}: ${details}` : reason })));
    client.addListener(AnamEvent.SERVER_WARNING, mine((text: string) => this.report({ type: "anam.warning", text })));
    client.addListener(AnamEvent.USER_SPEECH_STARTED, mine(() => this.report({ type: "anam.speechStarted" })));
    client.addListener(AnamEvent.USER_SPEECH_ENDED, mine(() => this.report({ type: "anam.speechEnded" })));
    client.addListener(AnamEvent.MIC_PERMISSION_DENIED, mine((refused: string) =>
      this.report({ type: "anam.microphone", microphone: { refused } })));
    client.addListener(AnamEvent.INPUT_AUDIO_STREAM_STARTED, mine((stream: MediaStream) =>
      this.report({ type: "anam.microphone", microphone: { stream } })));
    // Both carry the correlation id of the stream they belong to. A late one
    // for an answer already replaced is not this answer's business.
    client.addListener(AnamEvent.TALK_STREAM_INTERRUPTED, mine((correlationId: string) => this.onInterrupted(correlationId)));
    client.addListener(AnamEvent.MESSAGE_DELIVERY_FAILED, mine(({ correlationId }) => this.onDeliveryFailed(correlationId)));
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
    client.addListener(AnamEvent.MESSAGE_STREAM_EVENT_RECEIVED, mine((event: MessageStreamEvent) => {
      const { role, content, endOfSpeech, correlationId } = event;
      if (role !== MessageRole.PERSONA) return;
      // Persona words with a correlation id belong to that stream or to an
      // answer already replaced. Without one, they are this answer's.
      if (correlationId && !belongsTo(this.record, correlationId)) return;
      if (content) {
        recordSpoken(this.record, content);
        // Spoken words were certainly delivered. Without a correlation id,
        // confirm against the oldest stream still waiting for confirmation.
        // Only exact prefixes confirm: Anam's reported form can differ, and
        // a wrong confirmation would leave a gap instead of a repeat.
        const id = correlationId ?? this.record.streams.find((s) => s.confirmed.length < s.sent.length)?.correlationId;
        const stream = id ? streamOf(this.record, id) : undefined;
        if (id && stream?.sent.startsWith(stream.confirmed + content)
          && this.record.sent.startsWith(this.record.confirmed + content)) {
          recordConfirmed(this.record, id, content);
        }
        if (!this.record.dropped) this.report({ type: "anam.speaks" });
      }
      if (!endOfSpeech) return;
      this.quiet = true;
      if (!this.record.dropped) this.report({ type: this.record.complete ? "anam.spoken" : "anam.pauses" });
    }));
  }
}
