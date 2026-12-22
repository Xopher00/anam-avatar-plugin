import { defineControlUiPlugin } from "openclaw/plugin-sdk/control-ui";
import { createFeatureClient } from "openclaw/plugin-sdk/feature-contract";
import { contract } from "./contract.js";
import "./control-ui.css";

// The Anam SDK cannot run in this page: the Control UI shell CSP blocks
// its fetch to api.anam.ai (measured 2026-12-20, the Dec 14
// "Failed to start session"). The call runs in an iframe document the
// plugin serves itself, with its own CSP; this page only mints the
// token and forwards turns through the feature operations.


export default defineControlUiPlugin({
  id: contract.pluginId,
  activate(host) {
    host.ui.registerNavigation({ id: "avatar", label: "Anam Avatar", page: { id: "avatar" }, icon: "video" });
    // One call surface, two homes: the sidebar page and a panel that
    // opens beside any chat from the header button, so the face is
    // one click from the conversation it belongs to.
    // The panel's sessionKey is the chat it was opened beside; voice turns run there.
    const mountCall = (container: HTMLElement, host: Parameters<typeof createFeatureClient>[1], sessionKey?: string) => {
        const feature = createFeatureClient(contract, host);
        let man = "main";
        
        let live = false;
        let frameReady = false;
        // The page runs on OpenClaw's sandbox origin (host:18790);
        // the frame loads from the gateway origin. Learn the frame's
        // origin from its first message, never assume our own.
        let frameOrigin = "";
        const toFrame = (message: Record<string, unknown>) => {
          if (frameOrigin) frame.contentWindow?.postMessage(message, frameOrigin);
        };

        const stage = document.createElement("section");
        stage.className = "anam-stage";
        const frame = document.createElement("iframe");
        frame.src = "/plugins/anam-avatar/call";
        frame.allow = "microphone; autoplay";
        frame.title = "Anam call";

        const topbar = document.createElement("div");
        topbar.className = "anam-topbar";
        const name = document.createElement("div");
        name.className = "anam-name";
        name.textContent = man;
        const status = document.createElement("output");
        status.className = "anam-status";
        status.setAttribute("aria-live", "polite");
        status.textContent = "Not in a call";
        topbar.append(name, status);

        const bottom = document.createElement("div");
        bottom.className = "anam-bottom";
        const caption = document.createElement("div");
        caption.className = "anam-caption";
        caption.setAttribute("aria-live", "polite");
        const men = document.createElement("div");
        men.className = "anam-men";
        let chips: HTMLButtonElement[] = [];
        const renderChips = () => {
          men.replaceChildren();
          chips = menList.map((candidate) => {
            const chip = document.createElement("button");
            chip.type = "button";
            chip.textContent = candidate.label;
            chip.setAttribute("aria-pressed", String(candidate.id === man));
            chip.onclick = () => {
              man = candidate.id;
              name.textContent = candidate.label;
              for (const other of chips) other.setAttribute("aria-pressed", String(other === chip));
            };
            men.append(chip);
            return chip;
          });
        };
        let menList: { id: string; label: string }[] = [{ id: "main", label: "main" }];
        renderChips();
        feature.invoke("personas", {}).then(({ personas }) => {
          if (personas.length) {
            menList = personas;
            man = personas[0].id;
            name.textContent = personas[0].label;
            renderChips();
          }
        }).catch(() => {});
        const controls = document.createElement("div");
        controls.className = "anam-controls";
        const mute = document.createElement("button");
        mute.type = "button";
        mute.className = "anam-round";
        mute.textContent = "🎙";
        mute.setAttribute("aria-label", "Mute microphone");
        mute.disabled = true;
        let muted = false;
        mute.onclick = () => {
          muted = !muted;
          toFrame({ type: muted ? "anam:mute" : "anam:unmute" });
          mute.textContent = muted ? "🔇" : "🎙";
          mute.setAttribute("aria-label", muted ? "Unmute microphone" : "Mute microphone");
        };
        const call = document.createElement("button");
        call.type = "button";
        call.className = "anam-call";
        call.textContent = "📞";
        call.setAttribute("aria-label", "Start call");
        controls.append(mute, call);
        const typer = document.createElement("form");
        typer.className = "anam-typer";
        const typeInput = document.createElement("input");
        typeInput.placeholder = "Type instead of speaking…";
        typeInput.setAttribute("aria-label", "Type instead of speaking");
        typeInput.disabled = true;
        const typeSend = document.createElement("button");
        typeSend.type = "submit";
        typeSend.textContent = "Send";
        typeSend.disabled = true;
        typer.append(typeInput, typeSend);
        typer.onsubmit = async (event) => {
          event.preventDefault();
          const text = typeInput.value.trim();
          if (!text || !live) return;
          typeInput.value = "";
          caption.textContent = `You: ${text}`;
          armIdle();
          try {
            const reply = await feature.invoke("reply", { text, persona: man, sessionKey });
            caption.textContent = `${man}: ${reply.text}`;
            toFrame({ type: "anam:talk", text: reply.text });
          } catch (error) {
            caption.textContent = String(error);
          }
        };
        bottom.append(caption, men, controls, typer);
        stage.append(frame, topbar, bottom);
        container.append(stage);

        const setLive = (value: boolean, label: string) => {
          live = value;
          status.textContent = label;
          status.classList.toggle("live", value);
          call.classList.toggle("end", value);
          call.setAttribute("aria-label", value ? "End call" : "Start call");
          call.disabled = false;
          for (const chip of chips) chip.disabled = value;
          mute.disabled = !value;
          typeInput.disabled = !value;
          typeSend.disabled = !value;
          if (value) armIdle(); else clearIdle();
        };

        let idleTimer: ReturnType<typeof setTimeout> | undefined;
        const clearIdle = () => { if (idleTimer) clearTimeout(idleTimer); idleTimer = undefined; };
        const armIdle = () => {
          clearIdle();
          idleTimer = setTimeout(() => {
            toFrame({ type: "anam:stop" });
            setLive(false, "Call ended (idle)");
            caption.textContent = "";
          }, 180_000);
        };

        const onMessage = async (event: MessageEvent) => {
          if (event.source !== frame.contentWindow) return;
          const data = event.data as { type?: string; text?: string; message?: string };
          if (data.type === "anam:frame-ready") {
            frameOrigin = event.origin;
            frameReady = true;
            return;
          }
          if (!frameOrigin || event.origin !== frameOrigin) return;
          if (data.type === "anam:connected") {
            setLive(true, "Live");
            caption.textContent = `You're talking to ${man}. Just speak.`;
          } else if (data.type === "anam:user" && data.text) {
            armIdle();
            caption.textContent = `You: ${data.text}`;
            try {
              const reply = await feature.invoke("reply", { text: data.text, persona: man, sessionKey });
              caption.textContent = `${man}: ${reply.text}`;
              toFrame({ type: "anam:talk", text: reply.text });
            } catch (error) {
              caption.textContent = String(error);
            }
          } else if (data.type === "anam:ended" && live) {
            // Session cap or account switch: supply mints on the next
            // account and the call continues. The conversation lives
            // in the OpenClaw session, so nothing is lost.
            status.textContent = "Reconnecting…";
            try {
              const { sessionToken } = await feature.invoke("start_session", { persona: man });
              toFrame({ type: "anam:start", token: sessionToken });
            } catch (error) {
              setLive(false, "Call failed");
              caption.textContent = String(error);
            }
          } else if (data.type === "anam:error") {
            setLive(false, "Call failed");
            caption.textContent = data.message ?? "Call failed.";
          }
        };
        window.addEventListener("message", onMessage);

        call.onclick = async () => {
          if (live) {
            toFrame({ type: "anam:stop" });
            setLive(false, "Not in a call");
            caption.textContent = "";
            return;
          }
          call.disabled = true;
          status.textContent = "Connecting…";
          caption.textContent = "";
          try {
            if (!frameReady) throw new Error("call frame not ready yet");
            status.textContent = "Asking supply for a session…";
            const { sessionToken } = await Promise.race([
              feature.invoke("start_session", { persona: man }),
              new Promise<never>((_, reject) =>
                setTimeout(() => reject(new Error("supply did not answer in 40s")), 40_000),
              ),
            ]);
            status.textContent = "Session token received, starting face…";
            toFrame({ type: "anam:start", token: sessionToken });
            setTimeout(() => {
              if (!live && status.textContent?.includes("starting face")) {
                setLive(false, "Call failed");
                caption.textContent = "Face did not connect in 30s (mic permission or Anam session).";
              }
            }, 30_000);
          } catch (error) {
            setLive(false, "Call failed");
            caption.textContent = String(error);
          }
        };

        return {
          dispose: () => {
            clearIdle();
            window.removeEventListener("message", onMessage);
            toFrame({ type: "anam:stop" });
            stage.remove();
          },
        };
    };
    host.ui.registerPage({ id: "avatar", label: "Anam Avatar", mount: (container, context) => mountCall(container, context.host) });
    host.ui.registerPanel({
      id: "call",
      label: "Anam Avatar",
      icon: "video",
      mount: (container, context) => mountCall(container, context.host, context.props.sessionKey),
    });
    host.ui.registerAction({
      id: "open-call",
      label: "Video call",
      icon: "video",
      placement: "header",
      run({ sessionKey, agentId }) {
        host.ui.openPanel("call", { sessionKey, agentId });
      },
    });
  },
});
