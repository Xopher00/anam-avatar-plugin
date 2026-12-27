// Anam hears, speaks and stops its own voice when the user talks. This
// decides what the agent runs, when text is sent, and when to switch.
import { IDLE_MS, IdleTimer, Timers, formatClock, isSpeechActivity } from "./call-logic.js";
import { TokenStore } from "./token-store.js";
// Anam's free plan ends a session at 180 s.
export const PREFETCH_AT_MS = 120_000;
export const SWITCH_FROM_MS = 150_000;
export const SWITCH_LATEST_MS = 172_000;
// Anam closes a talk stream after 15 s without text.
export const STREAM_GAP_MS = 10_000;
export const NOISE_MS = 1_500;
// A shorter session counts as a failed connection, so a broken service
// cannot use up tokens.
const HEALTHY_SESSION_MS = 60_000;
const MAX_FAILURES = 2;
const CONNECT_TIMEOUT_MS = 30_000;
const END_SESSION_TIMEOUT_MS = 5_000;
// Anam can still count a session for some seconds after it is over.
const REFUSED_WAITS_MS = [3_000, 6_000, 10_000];
const REFUSED = /concurren|session limit/i;
const WORDS_TIMEOUT_MS = 4_000;
const SPEECH_END_TIMEOUT_MS = 30_000;
const LATE_PIECES_MS = 2_000;
const STOP_VERB = /\b(stop|cancel|abort|never ?mind)\b/i;
const STOP_PHRASE = /^(?:(?:stop|cancel|abort|never ?mind|please|it|that|this|now|everything)[\s.,!]*)+$/i;
export function isStopCommand(text) {
    return STOP_VERB.test(text) && STOP_PHRASE.test(text);
}
const messageOf = (error) => (error instanceof Error ? error.message : String(error));
export class CallSession {
    deps;
    state = "off";
    persona = { id: "main", label: "main" };
    muted = false;
    startedAt = 0;
    timers;
    idle;
    tokens;
    idleVideoUrl;
    session = 0;
    ready = false;
    readyAt = 0;
    failures = 0;
    refusals = 0;
    switchDue = false;
    switchForced = false;
    turnCount = 0;
    turn = null;
    waiting = [];
    outbox = [];
    openTurn = null;
    speaking = null;
    speakingUntil = 0;
    userSpeaking = false;
    held = false;
    awaitingWords = false;
    speechEndedAt = 0;
    lastWordsAt = 0;
    lastReplyMs = 0;
    replyMs = [];
    anamSessionIds = [];
    /** The session Anam still counts, until it is ended there. */
    anamSessionId = "";
    constructor(deps) {
        this.deps = deps;
        this.timers = new Timers(deps.clock);
        this.idle = new IdleTimer(IDLE_MS, () => this.end("idle"), deps.clock);
        this.tokens = new TokenStore(deps.clock, (persona) => deps.mint(persona), (token) => {
            this.idleVideoUrl = token.idleVideoUrl;
            this.showIdleVideo();
            // During a call the token held ahead is for the next session, not this one.
            if (!this.active)
                deps.onFace(token.faceState);
        });
    }
    get active() { return this.state !== "off"; }
    setPersona(persona) {
        this.persona = persona;
        this.prefetch();
    }
    frameReady() { this.showIdleVideo(); }
    setMuted(muted) {
        this.muted = muted;
        this.deps.toFrame({ type: muted ? "anam:mute" : "anam:unmute" });
    }
    start() {
        if (this.active)
            return;
        this.turn = null;
        this.waiting = [];
        this.anamSessionIds = [];
        this.failures = 0;
        this.refusals = 0;
        this.lastReplyMs = 0;
        this.replyMs = [];
        this.startedAt = this.deps.clock.now();
        this.setState("connecting");
        this.deps.onStatus("Connecting…");
        this.deps.onCaption("");
        void this.connect();
    }
    type(text) {
        if (this.state === "live")
            this.words(text);
    }
    /** The agent's accepted run goes on; its answer lands in the chat. */
    end(reason) {
        if (!this.active)
            return;
        this.session++;
        this.resetSpeech();
        this.outbox = [];
        this.timers.disarmAll();
        this.idle.cancel();
        this.deps.toFrame({ type: "anam:stop" });
        void this.endAtAnam();
        this.deps.log(`call ended: ${reason}`);
        this.setState("off");
        this.deps.onStatus(`Call ended (${reason})`);
        this.deps.record({
            kind: "end",
            durationSec: (this.deps.clock.now() - this.startedAt) / 1000,
            reason: reason.slice(0, 300),
            anamSessionIds: this.anamSessionIds.slice(-32),
            replyMs: this.replyMs.slice(-64),
        });
    }
    replyPiece({ turnId, text, part }) {
        const turn = this.turn;
        if (turn?.id !== turnId)
            return;
        turn.pieces++;
        if (!turn.cancelled && part >= turn.firstPart)
            this.outbox.push({ turn, text, part });
        turn.onPiece?.();
        this.flush();
    }
    frameMessage(message) {
        if (!this.active)
            return;
        // Words can cross with the start of the next session.
        const lateWords = message.type === "anam:user" && message.session === this.session - 1;
        if (message.session !== this.session && !lateWords)
            return;
        if (isSpeechActivity(message.type))
            this.idle.reset();
        switch (message.type) {
            case "anam:connected": return this.onReady(message.sessionId ?? "");
            case "anam:ended": return this.onClosed(message.reason ?? "closed", message.details);
            case "anam:error": return this.onError(message.message ?? "unknown error");
            case "anam:speech-started": return this.onUserSpeech(true);
            case "anam:speech-ended": return this.onUserSpeech(false);
            case "anam:user": return message.text?.trim() ? this.words(message.text.trim()) : undefined;
            case "anam:talk-sent": return this.onTalkSent();
            case "anam:interrupted": return this.onInterrupted(message.turnId);
            case "anam:delivery-failed": return this.onDeliveryFailed(message);
            case "anam:history": return this.onHistory(message);
        }
    }
    async connect(mine = ++this.session) {
        let token;
        try {
            token = await this.tokens.take(this.persona.id);
        }
        catch (error) {
            if (mine === this.session)
                this.connectionFailed(`no session token: ${messageOf(error)}`);
            return;
        }
        if (mine !== this.session)
            return;
        this.deps.onFace(token.faceState);
        this.deps.toFrame({ type: "anam:start", token: token.sessionToken, session: mine, muted: this.muted });
        this.timers.arm("connect", CONNECT_TIMEOUT_MS, () => this.connectionFailed("face did not connect in 30s"));
    }
    onReady(sessionId) {
        this.timers.disarm("connect");
        this.ready = true;
        this.readyAt = this.deps.clock.now();
        this.refusals = 0;
        this.anamSessionId = sessionId;
        if (sessionId)
            this.anamSessionIds.push(sessionId);
        if (this.state === "connecting") {
            this.setState("live");
            this.idle.arm();
            this.deps.onCaption(`You're talking to ${this.persona.label}. Just speak.`);
            this.deps.record({ kind: "start" });
        }
        this.timers.arm("prefetch", PREFETCH_AT_MS, () => this.prefetch());
        this.timers.arm("switch", SWITCH_FROM_MS, () => {
            this.switchDue = true;
            this.prefetch();
            this.maybeSwitch();
        });
        this.timers.arm("force", SWITCH_LATEST_MS, () => {
            this.switchForced = true;
            this.maybeSwitch();
        });
        this.tick();
        this.flush();
    }
    maybeSwitch() {
        if (this.state !== "live" || !this.ready || !this.switchDue)
            return;
        if (!this.tokens.has(this.persona.id))
            return;
        const busy = this.userSpeaking || this.held || this.awaitingWords || this.speaking || this.openTurn;
        if (busy && !this.switchForced)
            return;
        this.deps.log(`switching session after ${this.sessionAgeSec()}s${busy ? " (no pause found)" : ""}`);
        this.failures = 0;
        this.reconnect();
    }
    reconnect() {
        this.resetSpeech();
        this.timers.disarmAll();
        this.deps.onStatus("One moment…");
        void this.changeSession();
    }
    /** Anam allows one session, so the old one is ended before the next starts. */
    async changeSession() {
        const mine = ++this.session;
        this.deps.toFrame({ type: "anam:stop" });
        if (this.anamSessionId)
            await this.endAtAnam();
        if (mine === this.session)
            await this.connect(mine);
    }
    /** Never rejects and never takes long: the call goes on either way. */
    endAtAnam() {
        const sessionId = this.anamSessionId;
        this.anamSessionId = "";
        if (!sessionId)
            return Promise.resolve();
        return new Promise((resolve) => {
            const failed = (error) => {
                this.deps.log(`session not ended at Anam: ${String(error)}`);
                resolve();
            };
            const timeout = this.deps.clock.set(() => failed("no answer in 5s"), END_SESSION_TIMEOUT_MS);
            this.deps.endSession(sessionId).then(resolve, failed).finally(() => this.deps.clock.clear(timeout));
        });
    }
    onClosed(reason, details) {
        const healthy = this.ready && this.deps.clock.now() - this.readyAt >= HEALTHY_SESSION_MS;
        const text = details ? `${reason}: ${details}` : reason;
        this.deps.log(`Anam closed the session after ${this.sessionAgeSec()}s: ${text}`);
        if (/MICROPHONE/.test(reason))
            return this.end(text);
        if (!healthy)
            return this.connectionFailed(text);
        this.failures = 0;
        this.reconnect();
    }
    onError(message) {
        this.deps.log(`frame error: ${message}`);
        if (this.ready)
            return this.deps.onCaption(message);
        if (/permission|NotAllowed/i.test(message))
            return this.end(message);
        if (REFUSED.test(message) && this.refusals < REFUSED_WAITS_MS.length)
            return this.connectLater();
        this.connectionFailed(message);
    }
    connectLater() {
        // Anything more from the refused session is ignored.
        const mine = ++this.session;
        this.timers.disarm("connect");
        this.deps.onStatus("One moment…");
        this.timers.arm("retry", REFUSED_WAITS_MS[this.refusals++], () => void this.connect(mine));
    }
    connectionFailed(reason) {
        this.failures++;
        if (this.state === "connecting" || this.failures >= MAX_FAILURES)
            return this.end(reason);
        this.reconnect();
    }
    prefetch() {
        this.tokens.prefetch(this.persona.id).then(() => this.maybeSwitch(), (error) => {
            this.deps.log(`token prefetch failed: ${messageOf(error)}`);
            if (!this.active)
                this.deps.onCaption(messageOf(error));
        });
    }
    words(text) {
        this.idle.reset();
        this.lastWordsAt = this.deps.clock.now();
        this.deps.onCaption(`You: ${text}`);
        this.awaitingWords = false;
        this.timers.disarm("words");
        if (!this.userSpeaking) {
            this.held = false;
            this.timers.disarm("hold");
        }
        this.stopVoice();
        if (isStopCommand(text))
            return this.stopWork();
        if (!this.turn) {
            this.outbox = [];
            return void this.run(text);
        }
        if (this.turn.cancelled)
            this.waiting.push(text);
        else
            void this.steer(this.turn, text);
    }
    stopWork() {
        this.outbox = [];
        this.waiting = [];
        if (!this.turn || this.turn.cancelled)
            return;
        this.turn.cancelled = true;
        this.deps.interrupt(this.turn.id).catch((error) => this.deps.log(`interrupt failed: ${String(error)}`));
    }
    async steer(turn, text) {
        turn.steering++;
        turn.caption = "";
        const { accepted, part } = await this.deps.steer({ turnId: turn.id, text }).catch((error) => {
            this.deps.log(`new words not taken by the running turn: ${String(error)}`);
            return { accepted: false, part: 0 };
        });
        turn.steering--;
        if (turn.cancelled || this.state === "off")
            return;
        if (accepted)
            turn.steered.push({ text, part });
        else
            this.waiting.push(text);
        turn.firstPart = accepted ? part : Infinity;
        this.outbox = this.outbox.filter((piece) => piece.part === undefined || piece.part >= turn.firstPart);
        this.flush();
        if (!this.turn)
            this.runWaiting();
    }
    runWaiting() {
        if (!this.waiting.length || this.state !== "live")
            return;
        const next = this.waiting.join("\n");
        this.waiting = [];
        void this.run(next);
    }
    async run(prompt) {
        const turn = {
            id: `turn-${this.deps.clock.now()}-${++this.turnCount}`,
            caption: "", pieces: 0, cancelled: false, firstPart: 0, steering: 0, steered: [],
        };
        this.turn = turn;
        try {
            const reply = await this.deps.reply({ text: prompt, turnId: turn.id });
            await this.latePieces(turn, reply.pieces);
            if (!turn.pieces && !turn.cancelled && reply.text && reply.part >= turn.firstPart) {
                this.outbox.push({ turn, text: reply.text, part: reply.part });
            }
            // Accepted, but the turn ended before the agent wrote with them.
            const unanswered = turn.steered.filter((words) => words.part > reply.part);
            if (!turn.cancelled && this.turn === turn)
                this.waiting.unshift(...unanswered.map((words) => words.text));
        }
        catch (error) {
            if (!turn.cancelled)
                this.deps.onCaption(String(error));
        }
        if (this.turn !== turn)
            return;
        this.turn = null;
        if (!turn.cancelled) {
            this.outbox.push({ turn });
            this.flush();
        }
        this.runWaiting();
    }
    /** Pieces travel as events and can land after the reply itself. */
    latePieces(turn, expected) {
        if (turn.pieces >= expected)
            return Promise.resolve();
        return new Promise((resolve) => {
            const timeout = this.deps.clock.set(resolve, LATE_PIECES_MS);
            turn.onPiece = () => {
                if (turn.pieces < expected)
                    return;
                this.deps.clock.clear(timeout);
                resolve();
            };
        });
    }
    flush() {
        while (this.outbox.length && this.ready && !this.held && !this.userSpeaking) {
            const { turn, text } = this.outbox[0];
            if (turn.steering)
                break;
            if (text !== undefined && turn !== this.openTurn) {
                // One voice at a time, and nothing new on a session about to end.
                if (this.speaking || this.switchDue)
                    break;
                this.openTurn = turn;
            }
            this.outbox.shift();
            if (text !== undefined)
                this.say(turn, text);
            else if (turn === this.openTurn)
                this.closeStream();
        }
        this.maybeSwitch();
    }
    say(turn, text) {
        this.deps.toFrame({ type: "anam:talk-chunk", turnId: turn.id, text });
        turn.caption += text;
        this.deps.onCaption(`${this.persona.label}: ${turn.caption.trim()}`);
        this.speaking = turn;
        // Anam reports the end of speech; this estimate covers a lost report.
        const now = this.deps.clock.now();
        this.speakingUntil = Math.max(now, this.speakingUntil) + text.length * 65;
        this.timers.arm("voice", this.speakingUntil - now + 1_500, () => this.voiceDone());
        this.timers.arm("gap", STREAM_GAP_MS, () => {
            this.closeStream();
            this.flush();
        });
    }
    closeStream() {
        if (!this.openTurn)
            return;
        this.deps.toFrame({ type: "anam:talk-end", turnId: this.openTurn.id });
        this.openTurn = null;
        this.timers.disarm("gap");
    }
    voiceDone() {
        this.speaking = null;
        this.speakingUntil = 0;
        this.timers.disarm("voice");
        this.flush();
    }
    cutVoice() {
        this.speaking = null;
        this.speakingUntil = 0;
        this.openTurn = null;
        this.timers.disarm("voice");
        this.timers.disarm("gap");
    }
    // Anam has normally stopped by itself when words arrive. This covers
    // typed words and an interruption that Anam did not report.
    stopVoice() {
        if (!this.speaking)
            return;
        this.deps.toFrame({ type: "anam:interrupt" });
        this.cutVoice();
    }
    onUserSpeech(started) {
        this.userSpeaking = started;
        if (started)
            return this.timers.arm("hold", SPEECH_END_TIMEOUT_MS, () => this.release());
        this.speechEndedAt = this.deps.clock.now();
        this.awaitingWords = true;
        this.timers.arm("words", WORDS_TIMEOUT_MS, () => {
            this.awaitingWords = false;
            this.maybeSwitch();
        });
        // The noise hold only guards words still in flight. When the
        // transcript already arrived, holding would just delay the reply.
        if (this.deps.clock.now() - this.lastWordsAt > NOISE_MS)
            this.holdBriefly();
        else
            this.flush();
    }
    holdBriefly() {
        this.held = true;
        this.timers.arm("hold", NOISE_MS, () => this.release());
    }
    release() {
        this.userSpeaking = false;
        this.held = false;
        this.flush();
    }
    onInterrupted(turnId) {
        if (!turnId || this.speaking?.id !== turnId)
            return;
        this.cutVoice();
        if (!this.userSpeaking)
            this.holdBriefly();
    }
    onDeliveryFailed(message) {
        this.deps.log(`speech not delivered: ${message.message ?? "not confirmed by Anam"}`);
        if (!message.turnId || this.speaking?.id !== message.turnId)
            return;
        this.deps.onCaption("Part of the reply was not spoken. It is in the chat.");
        this.cutVoice();
        this.flush();
    }
    onTalkSent() {
        if (!this.speechEndedAt)
            return;
        this.lastReplyMs = this.deps.clock.now() - this.speechEndedAt;
        this.replyMs.push(this.lastReplyMs);
        this.speechEndedAt = 0;
    }
    onHistory(message) {
        if (message.lastRole === "persona" && !this.openTurn)
            this.voiceDone();
    }
    resetSpeech() {
        this.cutVoice();
        this.ready = false;
        this.switchDue = false;
        this.switchForced = false;
        this.userSpeaking = false;
        this.held = false;
        this.awaitingWords = false;
    }
    setState(state) {
        this.state = state;
        this.deps.onState(state);
    }
    tick() {
        const elapsed = formatClock(this.deps.clock.now() - this.startedAt);
        const reply = this.lastReplyMs ? ` · last reply ${(this.lastReplyMs / 1000).toFixed(1)}s` : "";
        this.deps.onStatus(`Live ${elapsed}${reply} · idle ends in ${formatClock(this.idle.remainingMs())} of silence`);
        this.timers.arm("tick", 1_000, () => this.tick());
    }
    showIdleVideo() {
        if (this.idleVideoUrl)
            this.deps.toFrame({ type: "anam:idle-video", url: this.idleVideoUrl });
    }
    sessionAgeSec() {
        return this.ready ? Math.round((this.deps.clock.now() - this.readyAt) / 1000) : 0;
    }
}
