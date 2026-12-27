import { defineControlUiPlugin } from "openclaw/plugin-sdk/control-ui";
import { createFeatureClient } from "openclaw/plugin-sdk/feature-contract";
import { contract } from "./contract.js";
import { CallSession } from "./call-session.js";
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
const log = (text) => console.warn(`anam-avatar: ${text}`);
function element(tag, className, text = "") {
    const node = document.createElement(tag);
    node.className = className;
    node.textContent = text;
    return node;
}
function button(className, text, label = text) {
    const node = element("button", className, text);
    node.type = "button";
    node.setAttribute("aria-label", label);
    return node;
}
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
function personaChips(personas, choose) {
    const chips = personas.map((persona) => {
        const chip = button("", persona.label);
        chip.onclick = () => {
            for (const other of chips)
                other.setAttribute("aria-pressed", String(other === chip));
            choose(persona);
        };
        return chip;
    });
    return chips;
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
    const ui = buildStage();
    let persona = { id: "main", label: "the persona", agentId: "main" };
    // The sidebar page belongs to no chat.
    const sessionKeyOf = () => chatKey ?? `agent:${persona.agentId}:main`;
    const chat = linkChat(host, sessionKeyOf, (event) => session.chatEvent(event));
    let chips = [];
    let notReady = "The call window is not ready yet.";
    const onState = (state) => {
        const live = state === "live";
        ui.status.classList.toggle("live", live);
        ui.call.classList.toggle("end", state !== "off");
        ui.call.setAttribute("aria-label", state === "off" ? "Start call" : "End call");
        for (const chip of chips)
            chip.disabled = state !== "off";
        for (const control of [ui.mute, ui.input, ui.send])
            control.disabled = !live;
    };
    const session = new CallSession({
        clock: browserClock,
        toFrame: (message) => frame.post(message),
        mint: (id) => feature.invoke("start_session", { persona: id }),
        endSession: async (sessionId) => {
            await feature.invoke("end_session", { sessionId });
        },
        send: chat.send,
        stopAgent: chat.stop,
        record: (record) => {
            feature.invoke("handover", { ...record, label: persona.label, sessionKey: sessionKeyOf() }).catch((error) => {
                ui.caption.textContent = `Call record failed: ${String(error)}`;
            });
        },
        onState,
        onStatus: (text) => { ui.status.textContent = text; },
        onCaption: (text) => { ui.caption.textContent = text; },
        onFace: (state = "ready") => { ui.face.textContent = FACE_NOTES[state] ?? ""; },
        log,
    });
    const showPersonas = (personas) => {
        chips = personaChips(personas, (next) => {
            persona = next;
            ui.name.textContent = next.label;
            session.setPersona(next);
        });
        ui.personas.replaceChildren(...(personas.length > 1 ? chips : []));
        if (!session.active)
            chips[0].click();
        startIfRequested();
    };
    // Needs both the persona list and the call page, in either order.
    const startIfRequested = () => {
        if (!startAtOnce || !chips.length || !frame.ready)
            return;
        startAtOnce = false;
        session.start();
    };
    bindMute(ui.mute, (muted) => session.setMuted(muted));
    ui.call.onclick = () => {
        if (session.active)
            session.end("owner");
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
        message: (message) => session.frameMessage(message),
    });
    onState("off");
    container.append(ui.stage);
    feature.invoke("personas", {}).then(({ personas }) => showPersonas(personas.length ? personas : [persona]), (error) => {
        log(`personas failed: ${String(error)}`);
        showPersonas([persona]);
    });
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
