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
export function isSpeechActivity(type) {
    return typeof type === "string" && ACTIVITY_TYPES.has(type);
}
export function formatDuration(totalSec) {
    const sec = Math.max(0, Math.round(totalSec));
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return m ? `${m}m ${String(s).padStart(2, "0")}s` : `${s}s`;
}
export function formatClock(ms) {
    const sec = Math.max(0, Math.ceil(ms / 1000));
    return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}
export function isSessionChangedError(error) {
    const text = String(error?.message ?? error);
    return /session[^.]{0,60}(changed|stale|mismatch|superseded|replaced)|writer|admission/i.test(text);
}
// OpenClaw's assistant events carry the whole text so far, the newest
// part, or both. Returns only what has not been returned before.
export class ReplyText {
    seen = "";
    itemId;
    next(data) {
        if (typeof data.text !== "string") {
            this.seen += data.delta ?? "";
            return data.delta ?? "";
        }
        const before = this.seen;
        const sameItem = data.itemId === this.itemId;
        this.seen = data.text;
        this.itemId = data.itemId;
        if (data.text.startsWith(before))
            return data.text.slice(before.length);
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
    held = "";
    push(piece) {
        this.held += piece;
        const tag = this.held.replace(/\[\[[^\]]*\]\]/g, (m) => " ".repeat(m.length)).indexOf("[[");
        let cut = tag === -1 ? this.held.length : tag;
        const word = /\S+$/.exec(this.held.slice(0, cut));
        // A word closed by sentence punctuation cannot grow into a voice
        // id or tag, so it need not wait for the next piece.
        if (word && word[0].length <= MAX_HELD_WORD && !/[.!?…]["'”’)]?$/.test(word[0]))
            cut = word.index;
        const out = this.held.slice(0, cut);
        this.held = this.held.slice(cut);
        return speechText(out);
    }
    flush() {
        const out = this.held;
        this.held = "";
        return speechText(out);
    }
}
export function speechText(text) {
    return text
        .replace(/\[\[[^\]]*\]\]/g, " ")
        .replace(/\b[a-z]{2}-[A-Z]{2}-[A-Za-z]+Neural\b/g, " ")
        .replace(/ {2,}/g, " ");
}
/** One pending timer per name; arming a name again replaces it. */
export class Timers {
    clock;
    pending = new Map();
    constructor(clock) {
        this.clock = clock;
    }
    arm(name, ms, fn) {
        this.disarm(name);
        this.pending.set(name, this.clock.set(() => {
            this.pending.delete(name);
            fn();
        }, ms));
    }
    disarm(name) {
        if (this.pending.has(name))
            this.clock.clear(this.pending.get(name));
        this.pending.delete(name);
    }
    disarmAll() {
        for (const name of [...this.pending.keys()])
            this.disarm(name);
    }
}
export class IdleTimer {
    ms;
    onFire;
    clock;
    handle;
    deadline = 0;
    constructor(ms, onFire, clock) {
        this.ms = ms;
        this.onFire = onFire;
        this.clock = clock;
    }
    arm() {
        this.cancel();
        this.deadline = this.clock.now() + this.ms;
        this.handle = this.clock.set(() => {
            this.handle = undefined;
            this.onFire();
        }, this.ms);
    }
    reset() {
        if (this.handle !== undefined)
            this.arm();
    }
    cancel() {
        if (this.handle !== undefined)
            this.clock.clear(this.handle);
        this.handle = undefined;
    }
    remainingMs() {
        return this.handle === undefined ? 0 : Math.max(0, this.deadline - this.clock.now());
    }
}
/** A piece is either the next part of the text or the whole text so far. */
function joinPiece(before = "", piece = "") {
    return piece.startsWith(before) ? piece : before + piece;
}
function errorText(error) {
    const e = error;
    const cause = e?.details?.cause ?? e?.cause;
    return `${String(e?.message ?? error)}${cause ? ` (${JSON.stringify(cause)})` : ""}`;
}
// Owns exactly one SDK client at a time. Every message it posts names
// its session, so the panel can ignore a replaced one.
export function createFrameController(deps) {
    let client = null;
    let session = 0;
    let startCount = 0;
    let listeners = [];
    const openStreams = new Map();
    // An interruption can arrive after a stream ended, while it plays.
    const turnOfStream = new Map();
    async function teardown() {
        const old = client;
        const oldListeners = listeners;
        client = null;
        listeners = [];
        openStreams.clear();
        turnOfStream.clear();
        if (!old)
            return;
        for (const [event, cb] of oldListeners)
            old.removeListener(event, cb);
        await old.stopStreaming().catch(() => { });
    }
    function dropStream(correlationId, type, post) {
        const turnId = turnOfStream.get(correlationId);
        if (!turnId)
            return;
        if (openStreams.get(turnId)?.getCorrelationId() === correlationId)
            openStreams.delete(turnId);
        post({ type, turnId });
    }
    function subscribe(target, post) {
        // Keyed by message id, never by text: people repeat themselves.
        const forwarded = new Set();
        const partialUser = new Map();
        const forwardUser = (id, text) => {
            if (forwarded.has(id))
                return;
            forwarded.add(id);
            post({ type: "anam:user", text });
        };
        const listen = (event, cb) => {
            listeners.push([event, cb]);
            target.addListener(event, cb);
        };
        const ev = deps.events;
        listen(ev.MESSAGE_HISTORY_UPDATED, (messages) => {
            const last = messages[messages.length - 1];
            post({ type: "anam:history", lastRole: last?.role });
            // Every unseen user message, not only a trailing one: a persona
            // message in the same update must not swallow the user's turn.
            // The SDK lists each piece of a user message under the same id.
            const texts = new Map();
            for (const { id, role, content } of messages) {
                if (role === "user")
                    texts.set(id, joinPiece(texts.get(id), content));
            }
            for (const [id, text] of texts)
                forwardUser(id, text);
        });
        // The SDK emits this before the history update for the same message.
        listen(ev.MESSAGE_STREAM_EVENT_RECEIVED, ({ id, role, content, endOfSpeech }) => {
            if (role !== "user")
                return;
            const text = joinPiece(partialUser.get(id), content);
            partialUser.set(id, text);
            if (!endOfSpeech)
                return;
            partialUser.delete(id);
            if (text)
                forwardUser(id, text);
        });
        listen(ev.SESSION_READY, (sessionId) => post({ type: "anam:connected", sessionId }));
        listen(ev.CONNECTION_CLOSED, (reason, details) => post({ type: "anam:ended", reason, details }));
        listen(ev.USER_SPEECH_STARTED, () => post({ type: "anam:speech-started" }));
        listen(ev.USER_SPEECH_ENDED, () => post({ type: "anam:speech-ended" }));
        listen(ev.TALK_STREAM_INTERRUPTED, (correlationId) => dropStream(correlationId, "anam:interrupted", post));
        listen(ev.MESSAGE_DELIVERY_FAILED, (failure) => dropStream(failure.correlationId, "anam:delivery-failed", post));
    }
    async function start(command) {
        const mine = ++startCount;
        await teardown();
        // Stopped or restarted while the old client shut down.
        if (mine !== startCount)
            return;
        session = command.session ?? 0;
        const own = session;
        const post = (message) => deps.post({ ...message, session: own });
        try {
            const next = deps.createClient(command.token);
            client = next;
            // Before streaming, so a muted caller is never heard.
            if (command.muted)
                next.muteInputAudio();
            subscribe(next, post);
            await next.streamToVideoElement(deps.videoId);
            // Overtaken while connecting: the teardown then had nothing to close yet.
            if (mine !== startCount)
                await next.stopStreaming().catch(() => { });
        }
        catch (error) {
            if (mine === startCount)
                post({ type: "anam:error", message: errorText(error) });
        }
    }
    async function say(turnId, text) {
        const own = session;
        try {
            if (!client)
                throw new Error("no session");
            let stream = openStreams.get(turnId);
            if (!stream?.isActive()) {
                stream = client.createTalkMessageStream();
                openStreams.set(turnId, stream);
                turnOfStream.set(stream.getCorrelationId(), turnId);
            }
            await stream.streamMessageChunk(text, false);
            deps.post({ type: "anam:talk-sent", turnId, session: own });
        }
        catch (error) {
            openStreams.delete(turnId);
            deps.post({ type: "anam:delivery-failed", turnId, message: errorText(error), session: own });
        }
    }
    async function endSpeech(turnId) {
        const stream = openStreams.get(turnId);
        openStreams.delete(turnId);
        if (stream?.isActive())
            await stream.endMessage();
    }
    async function handle(command) {
        switch (command.type) {
            case "anam:start":
                if (command.token)
                    await start(command);
                break;
            case "anam:talk-chunk":
                if (command.turnId && command.text)
                    await say(command.turnId, command.text);
                break;
            case "anam:talk-end":
                if (command.turnId)
                    await endSpeech(command.turnId);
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
