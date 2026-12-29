// No DOM and no SDK import: the Anam client is injected, so node:test
// can drive this with a fake one.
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
// Anam closes a talk stream after 15 s without text, for example during a slow tool.
const STREAM_GAP_MS = 12_000;
/** A piece is either the next part of the text or the whole text so far. */
function joinPiece(before = "", piece = "") {
    return piece.startsWith(before) ? piece : before + piece;
}
function errorText(error) {
    const e = error;
    const cause = e?.details?.cause ?? e?.cause;
    return `${String(e?.message ?? error)}${cause ? ` (${JSON.stringify(cause)})` : ""}`;
}
export function createFrameController(deps) {
    const now = deps.now ?? Date.now;
    let client = null;
    let startCount = 0;
    let listeners = [];
    let stream;
    let lastTextAt = 0;
    let answer = 0;
    let interruptedAnswer;
    async function teardown() {
        const old = client;
        for (const [event, cb] of listeners)
            old?.removeListener(event, cb);
        client = null;
        listeners = [];
        stream = undefined;
        if (!old)
            return;
        await old.stopStreaming().catch(() => { });
        // Not the SDK's CONNECTION_CLOSED: on a stop it sends that before it closes anything.
        deps.post({ type: "anam:old-closed" });
    }
    function subscribe(target, post) {
        const listen = (event, cb) => {
            listeners.push([event, cb]);
            target.addListener(event, cb);
        };
        // Keyed by message id, never by text: people repeat themselves.
        const forwarded = new Set();
        const ev = deps.events;
        listen(ev.MESSAGE_HISTORY_UPDATED, (messages) => {
            post({ type: "anam:message-done" });
            // The SDK lists each piece of a user message under the same id.
            const texts = new Map();
            for (const { id, role, content } of messages) {
                if (role === "user" && !forwarded.has(id))
                    texts.set(id, joinPiece(texts.get(id), content));
            }
            for (const [id, text] of texts) {
                forwarded.add(id);
                if (text.trim())
                    post({ type: "anam:user", text: text.trim() });
            }
        });
        listen(ev.SESSION_READY, (sessionId) => post({ type: "anam:connected", sessionId }));
        listen(ev.CONNECTION_CLOSED, (reason, details) => post({ type: "anam:closed", reason: details ? `${reason}: ${details}` : reason }));
        listen(ev.USER_SPEECH_STARTED, () => post({ type: "anam:speech-started" }));
        listen(ev.USER_SPEECH_ENDED, () => post({ type: "anam:speech-ended" }));
        const spoken = new Set();
        listen(ev.MESSAGE_STREAM_EVENT_RECEIVED, ({ id, role }) => {
            if (role !== "persona" || spoken.has(id))
                return;
            spoken.add(id);
            post({ type: "anam:persona-speaks" });
        });
        listen(ev.TALK_STREAM_INTERRUPTED, () => { interruptedAnswer = answer; });
        listen(ev.MESSAGE_DELIVERY_FAILED, () => post({ type: "anam:not-delivered" }));
    }
    async function start({ token = "", session, muted }) {
        const mine = ++startCount;
        await teardown();
        // Stopped or restarted while the old client shut down.
        if (mine !== startCount)
            return;
        // The panel ignores what a replaced session still says.
        const post = (message) => deps.post({ ...message, session });
        try {
            const next = deps.createClient(token);
            client = next;
            // Before streaming, so a muted caller is never heard.
            if (muted)
                next.muteInputAudio();
            subscribe(next, post);
            await next.streamToVideoElement(deps.videoId);
            // Overtaken while connecting: the teardown then had nothing to close yet.
            if (mine !== startCount)
                await next.stopStreaming().catch(() => { });
        }
        catch (error) {
            if (mine === startCount)
                post({ type: "anam:error", message: errorText(error), code: error.code });
        }
    }
    async function talk(command) {
        if (!client || command.answer === interruptedAnswer)
            return;
        answer = command.answer ?? 0;
        if (command.text) {
            const old = stream;
            const usable = old?.isActive() && now() - lastTextAt < STREAM_GAP_MS;
            const current = usable ? old : client.createTalkMessageStream();
            stream = current;
            lastTextAt = now();
            if (!usable && old?.isActive())
                await old.endMessage();
            await current.streamMessageChunk(command.text, false);
        }
        if (command.end && stream?.isActive())
            await stream.endMessage();
    }
    async function handle(command) {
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
