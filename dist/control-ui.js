// OpenClaw's side of the call: it shows the call page and gives it OpenClaw's own connection.
import { expose } from "comlink";
import { defineControlUiPlugin } from "openclaw/plugin-sdk/control-ui";
import { createFeatureClient } from "openclaw/plugin-sdk/feature-contract";
import { CALL_WIDGET, contract } from "./contract.js";
import { SAVE_PERSONA } from "./personas.js";
import { VERSION } from "./version.js";
// Kept out of the page's address, because a reload must not start a call.
let callRequested = false;
// In storage, because a phone can kill the tab in a call: Anam then counts the session
// until its own limit and refuses the next one.
const OPEN_SESSION = "anam-avatar.open-session";
const END_LEFTOVER_MS = 5_000;
const featureOf = (host) => createFeatureClient(contract, host);
/** The calls to supply that must also happen when the call page is gone. */
function keepCall(feature) {
    let running;
    const forget = (sessionId) => {
        if (localStorage.getItem(OPEN_SESSION) === sessionId)
            localStorage.removeItem(OPEN_SESSION);
    };
    const endSession = async (sessionId) => {
        await feature.invoke("end_session", { sessionId });
        forget(sessionId);
    };
    const endLeftover = async () => {
        const sessionId = localStorage.getItem(OPEN_SESSION);
        if (sessionId)
            await endSession(sessionId).catch((error) => console.warn(`anam-avatar: leftover session not ended: ${String(error)}`));
    };
    const offered = {
        async startSession(input) {
            const leftover = localStorage.getItem(OPEN_SESSION);
            if (leftover) {
                const limit = new Promise((resolve) => { setTimeout(resolve, END_LEFTOVER_MS); });
                await Promise.race([endLeftover(), limit]);
                // One try: supply refuses a session it no longer knows, and that must not slow every start.
                forget(leftover);
            }
            await feature.invoke("kill_sessions", {}).catch(() => { });
            return feature.invoke("start_session", input);
        },
        sessionOpened: (sessionId) => localStorage.setItem(OPEN_SESSION, sessionId),
        endSession,
        async record(record) {
            running = record.kind === "start" ? { record, at: Date.now() } : undefined;
            await feature.invoke("handover", record);
        },
    };
    return {
        offered,
        leave() {
            void endLeftover();
            if (!running)
                return;
            const { record, at } = running;
            running = undefined;
            feature.invoke("handover", { ...record, kind: "end", durationSec: (Date.now() - at) / 1000, reason: "the call page was closed" })
                .catch((error) => console.warn(`anam-avatar: call record failed: ${String(error)}`));
        },
    };
}
function followAgent(host) {
    const subscriptionId = `anam-avatar-${crypto.randomUUID()}`;
    let stopEvents = () => { };
    let unfollow = () => { };
    const offered = {
        onAgentEvent(listener) {
            stopEvents();
            stopEvents = host.onEvent("agent", (payload) => {
                const { sessionKey, stream, data } = payload;
                listener({ stream, ...(sessionKey ? { sessionKey } : {}), data: { phase: data?.phase, name: data?.name } });
            });
        },
        async follow(key) {
            await host.request("sessions.messages.subscribe", { key, subscriptionId });
            unfollow = () => void host.request("sessions.messages.unsubscribe", { key, subscriptionId }).catch(() => { });
        },
    };
    return { offered, stop() { stopEvents(); unfollow(); } };
}
// OpenClaw's side panel is a flex row: without a width the frame is 0 pixels wide there.
const FRAME_STYLE = "display:block;width:100%;height:calc(100dvh - 120px);max-height:100%;border:0;border-radius:16px";
function callFrame() {
    const frame = document.createElement("iframe");
    frame.src = `/plugins/anam-avatar/call?v=${VERSION}`;
    frame.allow = "microphone; autoplay; fullscreen";
    frame.title = "Video call";
    frame.style.cssText = FRAME_STYLE;
    return frame;
}
/** A popover is drawn over the whole page, and the frame in it does not load again. */
function fillScreen(frame, fill) {
    if (fill === frame.hasAttribute("popover"))
        return;
    if (fill) {
        frame.popover = "manual";
        frame.showPopover();
        Object.assign(frame.style, { inset: "0", padding: "0", width: "100vw", height: "100dvh", maxWidth: "none", maxHeight: "none", borderRadius: "0" });
    }
    else {
        frame.removeAttribute("popover");
        frame.style.cssText = FRAME_STYLE;
    }
}
// OpenClaw cuts the view's own host before it disposes of the view, so the end of a call needs the plugin's.
function mount(container, { host, props }, pluginHost, isWidget = false) {
    const startAtOnce = callRequested;
    callRequested = false;
    const feature = featureOf(host);
    const frame = callFrame();
    const call = keepCall(featureOf(pluginHost));
    const agent = followAgent(host);
    const offered = {
        ...call.offered,
        ...agent.offered,
        open: () => ({ version: VERSION, startAtOnce, ...(props?.sessionKey ? { chatKey: props.sessionKey } : {}) }),
        // On a phone a dashboard is a half sheet, too low for a face.
        callShown: (inCall) => { if (isWidget)
            fillScreen(frame, inCall && matchMedia("(pointer: coarse)").matches); },
        async log(text) {
            console.warn(`anam-avatar: ${text}`);
            await feature.invoke("log", { text: text.slice(0, 1000) }).catch(() => { });
        },
        personas: async () => (await feature.invoke("personas", {})).personas,
        savePersona: (input) => host.request(SAVE_PERSONA, { ...input }),
        voices: async (search) => (await feature.invoke("voices", { search })).voices,
        async agentIds() {
            if (!host.agents.rows.length)
                await host.agents.refresh();
            return host.agents.rows.map(({ id }) => id);
        },
    };
    // A channel for each load, not the shared window: there a page opened earlier would answer too.
    let port;
    frame.onload = () => {
        port?.close();
        const channel = new MessageChannel();
        port = channel.port1;
        expose(offered, port);
        frame.contentWindow?.postMessage("anam-avatar:host", location.origin, [channel.port2]);
    };
    container.append(frame);
    window.addEventListener("pagehide", call.leave);
    return {
        dispose() {
            window.removeEventListener("pagehide", call.leave);
            call.leave();
            port?.close();
            agent.stop();
            frame.remove();
        },
    };
}
export default defineControlUiPlugin({
    id: contract.pluginId,
    activate(host) {
        const page = { id: "avatar", label: "Anam Avatar", mount: (container, view) => mount(container, view, host) };
        host.ui.registerNavigation({ id: "avatar", label: "Anam Avatar", page: { id: "avatar" }, icon: "video" });
        host.ui.registerPage(page);
        host.ui.registerPanel({ ...page, id: "call", icon: "video" });
        // A chat's dashboard is the one page of ours that OpenClaw's Android app can show.
        host.ui.registerWidget({ id: CALL_WIDGET, label: "Video call", mount: (container, view) => mount(container, view, host, true) });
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
