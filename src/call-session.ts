// Anam hears, speaks and handles interruption; OpenClaw runs the agent.
// This carries words between them and changes the Anam session in time.
import { formatClock } from "./call-logic.js";
import { CallTiming } from "./call-timing.js";

// Anam's free plan ends a session at 180 s.
const PREFETCH_AT_MS = 120_000;
const CHANGE_FROM_MS = 150_000;
const CHANGE_LATEST_MS = 172_000;
const IDLE_MS = 300_000;
const CONNECT_TIMEOUT_MS = 30_000;
const END_SESSION_TIMEOUT_MS = 5_000;
// Anam can still count a session for some seconds after it is over.
const REFUSED_WAITS_MS = [3_000, 6_000, 10_000];
const REFUSED = /concurren|session limit/i;
// A session that closes sooner is not replaced, so a broken service cannot use up tokens.
const HEALTHY_SESSION_MS = 60_000;
// Anam session tokens and idle video links last an hour.
const TOKEN_MAX_AGE_MS = 50 * 60_000;

export interface Clock {
  now(): number;
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}
export interface Persona { id: string; label: string; agentId: string }
export interface SessionToken { sessionToken: string; idleVideoUrl?: string; faceState?: string }
export type CallState = "off" | "connecting" | "live";

export interface CallRecord {
  kind: "start" | "end";
  durationSec?: number;
  reason?: string;
  anamSessionIds?: string[];
}

/** OpenClaw's `chat` event, as far as a call needs it. */
export interface ChatEvent {
  runId: string;
  state: string;
  deltaText?: string;
  replace?: boolean;
  message?: { content?: string | Array<{ type?: string; text?: string }> };
  errorMessage?: string;
}

export interface FrameMessage {
  type?: string;
  session?: number;
  sessionId?: string;
  reason?: string;
  message?: string;
  text?: string;
  /** Anam's error code, when its SDK gave one. */
  code?: string;
  cover?: string;
  loopMovingMs?: number;
  loopReady?: number;
}

export type Orientation = "portrait" | "landscape";

export interface CallDeps {
  clock: Clock;
  toFrame(message: Record<string, unknown>): void;
  mint(personaId: string, orientation: Orientation): Promise<SessionToken>;
  orientation(): Orientation;
  endSession(sessionId: string): Promise<void>;
  /** `runId` comes back in the chat events that belong to these words. */
  send(runId: string, text: string): Promise<unknown>;
  stopAgent(): Promise<unknown>;
  record(record: CallRecord): void;
  onState(state: CallState): void;
  onStatus(text: string): void;
  onCaption(text: string): void;
  onFace(state: string | undefined): void;
  log(text: string): void;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

function textOf({ content }: NonNullable<ChatEvent["message"]>): string {
  if (typeof content === "string") return content;
  return (content ?? []).map((part) => (part.type === "text" ? part.text ?? "" : "")).join("");
}

// To OpenClaw a plain "stop" is a message like any other.
const STOP_VERB = /\b(stop|cancel|abort|never ?mind)\b/i;
const STOP_PHRASE = /^(?:(?:stop|cancel|abort|never ?mind|please|it|that|this|now|everything)[\s.,!]*)+$/i;
const isStop = (text: string) => STOP_VERB.test(text) && STOP_PHRASE.test(text);

export class CallSession {
  private state: CallState = "off";
  private persona: Persona = { id: "main", label: "main", agentId: "main" };
  private muted = false;
  private startedAt = 0;
  private lastActivity = 0;
  private tickTimer: unknown;
  private retryTimer: unknown;

  /** Numbers the Anam sessions; messages of a replaced one are ignored. */
  private session = 0;
  private connected = false;
  private since = 0;
  private refusals = 0;
  private held: { persona: string; orientation: Orientation; at: number; token: Promise<SessionToken> } | undefined;
  private idleVideoUrl: string | undefined;
  /** The session Anam still counts, until it is ended there. */
  private anamSessionId = "";
  private anamSessionIds: string[] = [];
  /** Somebody speaks, by Anam's account. Only a change of session looks at it. */
  private busy = false;

  /** Words the agent has not seen yet; until then its text answers older ones. */
  private awaiting = "";
  /** Numbers the agent's messages, so the frame can drop the rest of an interrupted one. */
  private answer = 0;
  private spoken = "";
  /** The final event repeats the whole text of a run that was streamed. */
  private streamedRun = "";
  /** What the agent wrote while no session was connected. */
  private pending = { text: "", end: false };

  private timing: CallTiming;

  constructor(private deps: CallDeps) {
    this.timing = new CallTiming(() => deps.clock.now(), (text) => deps.log(text));
  }

  get active(): boolean { return this.state !== "off"; }

  setPersona(persona: Persona) {
    this.persona = persona;
    this.held = this.mint();
  }

  /** The call page can load after the first token has arrived. */
  showIdleVideo() {
    if (this.idleVideoUrl) this.deps.toFrame({ type: "anam:idle-video", url: this.idleVideoUrl });
  }

  setMuted(muted: boolean) {
    this.muted = muted;
    this.deps.toFrame({ type: muted ? "anam:mute" : "anam:unmute" });
  }

  start() {
    if (this.active) return;
    this.startedAt = this.lastActivity = this.deps.clock.now();
    this.refusals = 0;
    this.anamSessionIds = [];
    this.awaiting = this.spoken = "";
    this.pending = { text: "", end: false };
    this.setState("connecting");
    this.deps.onStatus("Connecting…");
    this.deps.onCaption("");
    void this.open("call start");
    this.tick();
  }

  type(text: string) {
    if (this.state !== "live") return;
    this.deps.toFrame({ type: "anam:interrupt" });
    this.words(text, "typed");
  }

  /** The agent goes on with its work; the answer lands in the chat. */
  end(reason: string) {
    if (!this.active) return;
    this.session++;
    this.connected = false;
    this.deps.clock.clear(this.tickTimer);
    this.deps.clock.clear(this.retryTimer);
    this.deps.toFrame({ type: "anam:stop" });
    void this.endAtAnam();
    this.timing.endTurn("call ended");
    this.timing.endChange("call ended");
    this.deps.log(`call ended: ${reason}`);
    this.setState("off");
    this.deps.onStatus(`Call ended (${reason})`);
    this.deps.record({
      kind: "end",
      durationSec: (this.deps.clock.now() - this.startedAt) / 1000,
      reason: reason.slice(0, 300),
      anamSessionIds: this.anamSessionIds.slice(-32),
    });
  }

  frameMessage(message: FrameMessage) {
    if (!this.active) return;
    if (message.type === "anam:old-closed") return this.timing.changeStep("oldClosedMs");
    if (message.type === "anam:picture") {
      const { cover, loopMovingMs, loopReady } = message;
      return this.timing.changeStep("pictureMs", { cover, loopMovingMs, loopReady });
    }
    // Words can cross with a change of session.
    if (message.session !== this.session && message.type !== "anam:user") return;
    switch (message.type) {
      case "anam:connected": return this.onConnected(message.sessionId ?? "");
      case "anam:closed": return this.onClosed(message.reason ?? "closed");
      case "anam:error": return this.onError(message.message ?? "unknown error", message.code);
      case "anam:speech-started":
        this.timing.speechStarted();
        return this.heard(true);
      case "anam:speech-ended": return this.timing.speechEnded();
      case "anam:persona-speaks": return this.timing.personaSpeaks();
      case "anam:message-done": return this.heard(false);
      case "anam:user": return this.words(message.text ?? "", "spoken");
      case "anam:not-delivered": return this.deps.onCaption("Part of the reply was not spoken. It is in the chat.");
    }
  }

  chatEvent(event: ChatEvent) {
    if (this.state !== "live") return;
    if (event.runId === this.awaiting) {
      this.awaiting = "";
      this.nextAnswer();
    }
    if (event.deltaText) this.streamedRun = event.runId;
    if (this.awaiting || event.state === "status") return;
    if (event.state === "delta") {
      if (event.replace) this.nextAnswer();
      if (event.deltaText) this.speak(event.replace ? ` ${event.deltaText}` : event.deltaText);
      return;
    }
    if (event.state === "final" && event.message && this.streamedRun !== event.runId) this.speak(textOf(event.message));
    if (event.errorMessage) this.deps.onCaption(event.errorMessage);
    this.speak("", true);
    this.spoken = "";
  }

  private heard(busy: boolean) {
    this.busy = busy;
    this.lastActivity = this.deps.clock.now();
  }

  private words(text: string, input: "spoken" | "typed") {
    this.lastActivity = this.deps.clock.now();
    this.deps.onCaption(`You: ${text}`);
    if (isStop(text)) {
      this.awaiting = "";
      this.timing.endTurn("stopped");
      this.deps.stopAgent().catch((error) => this.deps.onCaption(messageOf(error)));
      return;
    }
    const runId = crypto.randomUUID();
    this.awaiting = runId;
    const turn = this.timing.startTurn(input);
    this.deps.send(runId, text).then(() => this.timing.turnStep("acceptedMs", turn), (error) => {
      if (this.awaiting === runId) this.awaiting = "";
      this.timing.endTurn("not sent", turn);
      this.deps.onCaption(`Not sent: ${messageOf(error)}`);
    });
  }

  private nextAnswer() {
    this.answer++;
    this.spoken = "";
  }

  private speak(text: string, end = false) {
    if (text) this.timing.turnStep("firstTextMs");
    if (!this.connected) {
      this.pending = { text: this.pending.text + text, end };
      return;
    }
    if (text) {
      this.heard(true);
      this.spoken += text;
      this.deps.onCaption(`${this.persona.label}: ${this.spoken.trim()}`);
    }
    this.deps.toFrame({ type: "anam:talk", answer: this.answer, text, end });
  }

  /** Anam allows one session, so the old one is ended before the next starts. */
  private async open(reason: string) {
    const mine = ++this.session;
    this.connected = this.busy = false;
    this.since = this.deps.clock.now();
    this.timing.startChange(reason);
    const hadSession = this.anamSessionId !== "";
    this.deps.toFrame({ type: "anam:stop" });
    await this.endAtAnam();
    if (mine !== this.session) return;
    if (hadSession) this.timing.changeStep("supplyEndedMs");
    let token: SessionToken;
    try {
      token = await this.takeToken();
    } catch (error) {
      if (mine === this.session) this.end(`no session token: ${messageOf(error)}`);
      return;
    }
    if (mine !== this.session) return;
    this.timing.changeStep("tokenMs");
    this.deps.onFace(token.faceState);
    this.deps.toFrame({ type: "anam:start", token: token.sessionToken, session: mine, muted: this.muted });
  }

  private onConnected(sessionId: string) {
    this.timing.changeStep("readyMs");
    this.connected = true;
    this.since = this.deps.clock.now();
    this.refusals = 0;
    this.anamSessionId = sessionId;
    if (sessionId) this.anamSessionIds.push(sessionId);
    if (this.state === "connecting") {
      this.setState("live");
      this.deps.onCaption(`You're talking to ${this.persona.label}. Just speak.`);
      this.deps.record({ kind: "start" });
    }
    const { text, end } = this.pending;
    this.pending = { text: "", end: false };
    if (text) this.speak(text, end);
  }

  private onClosed(reason: string) {
    const age = this.connected ? this.deps.clock.now() - this.since : 0;
    this.deps.log(`Anam closed the session after ${Math.round(age / 1000)}s: ${reason}`);
    if (age < HEALTHY_SESSION_MS) return this.end(reason);
    this.change(`closed by Anam: ${reason}`);
  }

  private onError(message: string, code = "no code") {
    this.deps.log(`frame error: ${message}`);
    if (this.connected) return this.deps.onCaption(message);
    this.timing.endChange("start failed", { error: code });
    if (!REFUSED.test(message) || this.refusals >= REFUSED_WAITS_MS.length) return this.end(message);
    // Anything more from the refused session is ignored.
    this.session++;
    this.deps.onStatus("One moment…");
    const wait = REFUSED_WAITS_MS[this.refusals++];
    this.since = this.deps.clock.now() + wait;
    this.retryTimer = this.deps.clock.set(() => void this.open(`refused, tried again after ${wait / 1000}s`), wait);
  }

  private change(reason: string) {
    this.deps.onStatus("One moment…");
    void this.open(reason);
  }

  private tick() {
    this.tickTimer = this.deps.clock.set(() => this.tick(), 1_000);
    const now = this.deps.clock.now();
    const age = now - this.since;
    const idleLeft = IDLE_MS - (now - this.lastActivity);
    if (idleLeft <= 0) return this.end("idle");
    if (!this.connected) {
      if (age >= CONNECT_TIMEOUT_MS) this.end("face did not connect in 30s");
      return;
    }
    if (age >= PREFETCH_AT_MS) this.held ??= this.mint();
    if (age >= CHANGE_LATEST_MS || (age >= CHANGE_FROM_MS && !this.busy)) {
      const reason = `after ${Math.round(age / 1000)}s${this.busy ? " (no pause found)" : ""}`;
      this.deps.log(`changing session ${reason}`);
      return this.change(reason);
    }
    this.deps.onStatus(`Live ${formatClock(now - this.startedAt)} · idle ends in ${formatClock(idleLeft)} of silence`);
  }

  private mint() {
    const orientation = this.deps.orientation();
    const token = this.deps.mint(this.persona.id, orientation);
    token.then(
      ({ idleVideoUrl, faceState }) => {
        this.idleVideoUrl = idleVideoUrl;
        this.showIdleVideo();
        // During a call the token held ahead is for the next session, not this one.
        if (!this.active) this.deps.onFace(faceState);
      },
      (error) => {
        this.deps.log(`no session token: ${messageOf(error)}`);
        if (!this.active) this.deps.onCaption(messageOf(error));
      },
    );
    return { persona: this.persona.id, orientation, at: this.deps.clock.now(), token };
  }

  private async takeToken(): Promise<SessionToken> {
    const { held } = this;
    this.held = undefined;
    // A token fixes the picture's shape, so one for another shape is dropped.
    if (held?.persona === this.persona.id && held.orientation === this.deps.orientation()
      && this.deps.clock.now() - held.at < TOKEN_MAX_AGE_MS) {
      const token = await held.token.catch(() => undefined);
      if (token) return token;
    }
    return this.mint().token;
  }

  /** Never rejects and never takes long: the call goes on either way. */
  private endAtAnam(): Promise<void> {
    const sessionId = this.anamSessionId;
    this.anamSessionId = "";
    if (!sessionId) return Promise.resolve();
    return new Promise((resolve) => {
      const failed = (error: unknown) => {
        this.deps.log(`session not ended at Anam: ${messageOf(error)}`);
        resolve();
      };
      const timeout = this.deps.clock.set(() => failed("no answer in 5s"), END_SESSION_TIMEOUT_MS);
      this.deps.endSession(sessionId).then(resolve, failed).finally(() => this.deps.clock.clear(timeout));
    });
  }

  private setState(state: CallState) {
    this.state = state;
    this.deps.onState(state);
  }
}
