// OpenClaw's side of the call: it shows the call page and gives it OpenClaw's own connection.
import { expose, windowEndpoint } from "comlink";
import { defineControlUiPlugin } from "openclaw/plugin-sdk/control-ui";
import { createFeatureClient } from "openclaw/plugin-sdk/feature-contract";
import { contract } from "./contract.js";
import { SAVE_PERSONA } from "./personas.js";
import { VERSION } from "./version.js";
// Kept out of the page's address, because a reload must not start a call.
let callRequested = false;
function mount(container, { host, props }) {
    const startAtOnce = callRequested;
    callRequested = false;
    const feature = createFeatureClient(contract, host);
    const frame = document.createElement("iframe");
    frame.src = `/plugins/anam-avatar/call?v=${VERSION}`;
    frame.allow = "microphone; autoplay; fullscreen";
    frame.title = "Video call";
    // OpenClaw's side panel is a flex row: without a width the frame is 0 pixels wide there.
    frame.style.cssText = "display:block;width:100%;height:calc(100dvh - 120px);max-height:100%;min-height:320px;border:0;border-radius:16px";
    container.append(frame);
    const subscriptionId = `anam-avatar-${crypto.randomUUID()}`;
    let stopEvents = () => { };
    let unfollow = () => { };
    const offered = {
        open: () => ({ version: VERSION, startAtOnce, ...(props?.sessionKey ? { chatKey: props.sessionKey } : {}) }),
        onAgentEvent(listener) {
            stopEvents();
            stopEvents = host.onEvent("agent", (payload) => {
                const { sessionKey, stream, data } = payload;
                listener({ stream, ...(sessionKey ? { sessionKey } : {}), data: { phase: data?.phase, name: data?.name } });
            });
        },
        async follow(sessionKey) {
            await host.request("sessions.messages.subscribe", { key: sessionKey, subscriptionId });
            unfollow = () => void host.request("sessions.messages.unsubscribe", { key: sessionKey, subscriptionId }).catch(() => { });
        },
        startSession: (input) => feature.invoke("start_session", input),
        endSession: async (sessionId) => { await feature.invoke("end_session", { sessionId }); },
        record: async (record) => { await feature.invoke("handover", record); },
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
    expose(offered, windowEndpoint(frame.contentWindow, window, location.origin), [location.origin]);
    return {
        dispose() {
            stopEvents();
            unfollow();
            frame.remove();
        },
    };
}
export default defineControlUiPlugin({
    id: contract.pluginId,
    activate(host) {
        const page = { id: "avatar", label: "Anam Avatar", mount };
        host.ui.registerNavigation({ id: "avatar", label: "Anam Avatar", page: { id: "avatar" }, icon: "video" });
        host.ui.registerPage(page);
        host.ui.registerPanel({ ...page, id: "call", icon: "video" });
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
