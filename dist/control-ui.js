import { defineControlUiPlugin } from "openclaw/plugin-sdk/control-ui";
import { createFeatureClient } from "openclaw/plugin-sdk/feature-contract";
import { contract } from "./contract.js";
import { CallSession } from "./call-session.js";
import { button, element } from "./dom.js";
import { createPersonaPicker } from "./persona-ui.js";
import { SAVE_PERSONA } from "./personas.js";
import { VERSION } from "./version.js";
import "./control-ui.css";
const browserClock = {
    now: () => Date.now(),
    set: (fn, ms) => setTimeout(fn, ms),
    clear: (handle) => clearTimeout(handle),
};
const FACE_NOTES = {
    seeding: "Stock face: this persona's own face is still being made.",
    failed: "Stock face: this persona's own face could not be made.",
    stock: "Stock face: no face of its own has been made for this persona yet.",
};
// Each line also goes to supply to be recorded: the console alone
// leaves the close reason readable nowhere after the call. The sink
// is set when the call screen mounts, the first place that can reach
// the gateway; a line that cannot be sent is still in the console.
let recordLine;
const log = (text) => {
    console.warn(`anam-avatar: ${text}`);
    recordLine?.(text.slice(0, 1000));
};
function buildStage() {
    const stage = element("section", "anam-stage");
    const frame = document.createElement("iframe");
    frame.src = `/plugins/anam-avatar/call?v=${VERSION}`;
    frame.allow = "microphone; autoplay";
    frame.title = "Anam call";
    const topbar = element("div", "anam-topbar");
    const name = element("div", "anam-name", "main");
    const status = element("output", "anam-status", `Not in a call · ${VERSION}`);
    status.setAttribute("aria-live", "polite");
    topbar.append(name, status);
    const caption = element("div", "anam-caption");
    caption.setAttribute("aria-live", "polite");
    const face = element("div", "anam-face");
    const personas = element("div", "anam-personas");
    const controls = element("div", "anam-controls");
    const mute = button("anam-round", "🎙", "Mute microphone");
    const call = button("anam-call", "📞", "Start call");
    controls.append(mute, call);
    const typer = element("form", "anam-typer");
    const input = document.createElement("input");
    input.placeholder = "Type instead of speaking…";
    input.setAttribute("aria-label", "Type instead of speaking");
    const send = element("button", "", "Send");
    send.type = "submit";
    typer.append(input, send);
    const bottom = element("div", "anam-bottom");
    bottom.append(face, caption, personas, controls, typer);
    stage.append(frame, topbar, bottom);
    return { stage, frame, name, status, face, caption, personas, mute, call, typer, input, send };
}
function bindMute(mute, setMuted) {
    let muted = false;
    mute.onclick = () => {
        muted = !muted;
        setMuted(muted);
        mute.textContent = muted ? "🔇" : "🎙";
        mute.setAttribute("aria-label", muted ? "Unmute microphone" : "Mute microphone");
    };
}
function bindTyper(typer, input, type) {
    typer.onsubmit = (event) => {
        event.preventDefault();
        const text = input.value.trim();
        if (!text)
            return;
        input.value = "";
        type(text);
    };
}
function linkFrame(frame, on) {
    // Not our own origin: this page runs on OpenClaw's sandbox origin.
    let origin = "";
    const onMessage = (event) => {
        if (event.source !== frame.contentWindow)
            return;
        if (event.data?.type === "anam:frame-ready") {
            if (event.data.version !== VERSION) {
                log(`call page is version ${event.data.version ?? "unknown"}, the panel is ${VERSION}`);
                return on.outdated();
            }
            origin = event.origin;
            on.ready();
        }
        else if (origin && event.origin === origin) {
            on.message(event.data);
        }
    };
    window.addEventListener("message", onMessage);
    return {
        get ready() { return origin !== ""; },
        post(message) {
            if (origin)
                frame.contentWindow?.postMessage(message, origin);
        },
        dispose: () => window.removeEventListener("message", onMessage),
    };
}
/** The conversation as OpenClaw's own chat has it. The key can change with the persona. */
function linkChat(host, keyOf, onEvent) {
    const subscriptionId = `anam-avatar-${crypto.randomUUID()}`;
    const stopEvents = host.onEvent("chat", (payload) => {
        const event = payload;
        if (event.sessionKey === keyOf())
            onEvent(event);
    });
    return {
        async send(runId, message) {
            const sessionKey = keyOf();
            // Every time, because a reconnect to the gateway drops the subscription.
            await host.request("sessions.messages.subscribe", { key: sessionKey, subscriptionId });
            await host.request("chat.send", { sessionKey, message, idempotencyKey: runId });
        },
        stop: () => host.request("chat.abort", { sessionKey: keyOf() }),
        dispose() {
            stopEvents();
            host.request("sessions.messages.unsubscribe", { key: keyOf(), subscriptionId })
                .catch((error) => log(`chat not unsubscribed: ${String(error)}`));
        },
    };
}
// Kept out of the page's address, because a reload must not start a call.
let callRequested = false;
function mountCall(container, host, chatKey, startAtOnce) {
    const feature = createFeatureClient(contract, host);
    recordLine = (text) => {
        feature.invoke("log", { text }).catch(() => { });
    };
    const ui = buildStage();
    let persona;
    const chatAgent = /^agent:([^:]+):/.exec(chatKey ?? "")?.[1];
    // The persona's agent answers, so a chat of another agent cannot carry the call.
    const sessionKeyOf = () => {
        const agentId = persona?.agentId ?? "main";
        return chatKey && chatAgent === agentId ? chatKey : `agent:${agentId}:main`;
    };
    const chat = linkChat(host, sessionKeyOf, (event) => session.chatEvent(event));
    let notReady = "The call window is not ready yet.";
    let noPersona = "The personas are still loading.";
    const onState = (state) => {
        const live = state === "live";
        ui.status.classList.toggle("live", live);
        ui.call.classList.toggle("end", state !== "off");
        ui.call.setAttribute("aria-label", state === "off" ? "Start call" : "End call");
        picker.setInCall(state !== "off");
        for (const control of [ui.mute, ui.input, ui.send])
            control.disabled = !live;
    };
    const session = new CallSession({
        clock: browserClock,
        toFrame: (message) => frame.post(message),
        mint: (id, orientation) => feature.invoke("start_session", { persona: id, orientation }),
        orientation: () => (ui.stage.clientHeight > ui.stage.clientWidth ? "portrait" : "landscape"),
        endSession: async (sessionId) => {
            await feature.invoke("end_session", { sessionId });
        },
        send: chat.send,
        stopAgent: chat.stop,
        record: (record) => {
            feature.invoke("handover", { ...record, label: persona?.label ?? "the avatar", sessionKey: sessionKeyOf() }).catch((error) => {
                ui.caption.textContent = `Call record failed: ${String(error)}`;
            });
        },
        onState,
        onStatus: (text) => { ui.status.textContent = text; },
        onCaption: (text) => { ui.caption.textContent = text; },
        onFace: (state = "ready") => { ui.face.textContent = FACE_NOTES[state] ?? ""; },
        log,
    });
    const picker = createPersonaPicker({
        row: ui.personas,
        stage: ui.stage,
        api: {
            list: () => feature.invoke("personas", {}),
            save: (input) => host.request(SAVE_PERSONA, { ...input }),
            voices: async (search) => (await feature.invoke("voices", { search })).voices,
            agentIds: async () => {
                if (!host.agents.rows.length)
                    await host.agents.refresh();
                return host.agents.rows.map(({ id }) => id);
            },
        },
        chatAgent: chatAgent ?? "main",
        onChoose: (next) => {
            persona = next;
            ui.name.textContent = next.label;
            ui.caption.textContent = chatAgent && chatAgent !== next.agentId
                ? `${next.label} is answered by the agent "${next.agentId}". This call goes to that agent's own chat.` : "";
            session.setPersona(next);
            startIfRequested();
        },
        onUnusable: (why) => {
            persona = undefined;
            startAtOnce = false;
            ui.name.textContent = "";
            ui.face.textContent = "";
            ui.caption.textContent = noPersona = why;
        },
    });
    // Needs both a persona and the call page, in either order.
    const startIfRequested = () => {
        if (!startAtOnce || !persona || !frame.ready)
            return;
        startAtOnce = false;
        session.start();
    };
    bindMute(ui.mute, (muted) => session.setMuted(muted));
    ui.call.onclick = () => {
        if (session.active)
            session.end("owner");
        else if (!persona)
            ui.caption.textContent = noPersona;
        else if (frame.ready)
            session.start();
        else
            ui.caption.textContent = notReady;
    };
    bindTyper(ui.typer, ui.input, (text) => session.type(text));
    const frame = linkFrame(ui.frame, {
        ready: () => {
            session.showIdleVideo();
            startIfRequested();
        },
        outdated: () => {
            notReady = "The plugin was updated. Reload this page with Ctrl+Shift+R.";
            ui.caption.textContent = notReady;
        },
        message: (message) => {
            if (message.type === "anam:log")
                log(message.message ?? "frame log line without text");
            else
                session.frameMessage(message);
        },
    });
    onState("off");
    container.append(ui.stage);
    picker.start();
    return {
        dispose: () => {
            session.end("panel closed");
            frame.dispose();
            chat.dispose();
            ui.stage.remove();
        },
    };
}
// A mount that throws must say so in the tab, not leave it empty:
// the owner may be on a phone with no console to read.
function mount(container, context, sessionKey) {
    const startAtOnce = callRequested;
    callRequested = false;
    try {
        return mountCall(container, context.host, sessionKey, startAtOnce);
    }
    catch (error) {
        log(`the call screen could not start: ${String(error)}`);
        const note = element("div", "anam-caption", `The call screen could not start: ${error instanceof Error ? error.message : String(error)}`);
        container.replaceChildren(note);
        context.reportError?.(error);
        return { dispose: () => note.remove() };
    }
}
export default defineControlUiPlugin({
    id: contract.pluginId,
    activate(host) {
        host.ui.registerNavigation({ id: "avatar", label: "Anam Avatar", page: { id: "avatar" }, icon: "video" });
        host.ui.registerPage({ id: "avatar", label: "Anam Avatar", mount: (container, context) => mount(container, context, context.props?.sessionKey) });
        host.ui.registerPanel({
            id: "call",
            label: "Anam Avatar",
            icon: "video",
            mount: (container, context) => mount(container, context, context.props?.sessionKey),
        });
        host.ui.registerAction({
            id: "open-call",
            label: "Video call",
            icon: "video",
            placement: "header",
            run({ sessionKey, agentId }) {
                // Not the side panel: on a phone it is too low for a face.
                callRequested = true;
                host.navigation.openPage({ id: "avatar", params: { sessionKey, ...(agentId ? { agentId } : {}) } });
            },
        });
    },
});
