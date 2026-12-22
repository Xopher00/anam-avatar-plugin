import { defineControlUiPlugin } from "openclaw/plugin-sdk/control-ui";
import { createFeatureClient } from "openclaw/plugin-sdk/feature-contract";
import { contract } from "./contract.js";
import {
  IDLE_MS,
  IdleTimer,
  ResendOnce,
  TurnGate,
  formatClock,
  formatTranscript,
  isSpeechActivity,
  shouldRemint,
  type HistoryMessage,
  type HistorySegment,
} from "./call-logic.js";
import "./control-ui.css";

// The Anam SDK cannot run in this page: the Control UI shell CSP blocks
// its fetch to api.anam.ai (measured 2026-12-20, the Dec 14
// "Failed to start session"). The call runs in an iframe document the
// plugin serves itself, with its own CSP; this page mints tokens,
// forwards turns, and keeps the call record. SDK events forwarded by
// the frame are the call state — this page keeps no parallel model,
// only UI facts (panel open, owner pressed stop) and the history
// segments the SDK reported.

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
        let manLabel = "main";
        let live = false;
        let connecting = false;
        let frameReady = false;
        // The page runs on OpenClaw's sandbox origin (host:18790);
        // the frame loads from the gateway origin. Learn the frame's
        // origin from its first message, never assume our own.
        let frameOrigin = "";
        const toFrame = (message: Record<string, unknown>) => {
          if (frameOrigin) frame.contentWindow?.postMessage(message, frameOrigin);
        };

        // Call record: one history segment per Anam session, kept
        // as the SDK reported it, concatenated only at handover.
        let segments: HistorySegment[] = [];
        // Turns this page itself saw, in order. The handover uses
        // these first: SDK history alone came back empty on a real
        // call (2026-12-22), and a record with no transcript is the
        // failure being fixed.
        let localLines: string[] = [];
        let sessionConnectedAt = 0;
        const streamedByTurn = new Map<string, string>();
        let callStartedAt = 0;
        let connectStartedAt = 0;
        let speechEndedAt = 0;
        let lastTurnMs = 0;
        let reminting = false;
        let recordWritten = true;
        const resend = new ResendOnce();
        const gate = new TurnGate();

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
              manLabel = candidate.label;
              name.textContent = candidate.label;
              for (const other of chips) other.setAttribute("aria-pressed", String(other === chip));
              heldToken = null;
              void premint();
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
            const changed = man !== personas[0].id;
            man = personas[0].id;
            manLabel = personas[0].label;
            name.textContent = personas[0].label;
            renderChips();
            if (changed) heldToken = null;
            void premint();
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
          await answerTurn(text);
        };
        bottom.append(caption, men, controls, typer);
        stage.append(frame, topbar, bottom);
        container.append(stage);

        // Pre-minted next token: minted on panel open and after
        // each SESSION_READY, so neither call start nor the cap
        // remint waits on supply. A held token for the wrong man
        // is dropped, never used.
        let heldToken: { man: string; token: string } | null = null;
        let minting: { man: string; promise: Promise<string> } | null = null;
        const mint = (): Promise<string> => {
          if (minting?.man === man) return minting.promise;
          const forMan = man;
          const start = () =>
            Promise.race([
              feature.invoke("start_session", { persona: forMan }).then((r) => r.sessionToken),
              new Promise<never>((_, reject) =>
                setTimeout(() => reject(new Error("supply did not answer in 40s")), 40_000),
              ),
            ]);
          // A mint for another man never answers this one.
          const promise = (minting ? minting.promise.catch(() => "").then(start) : start()).finally(() => {
            if (minting?.promise === promise) minting = null;
          });
          minting = { man: forMan, promise };
          return promise;
        };
        const premint = async () => {
          if (heldToken?.man === man) return;
          const forMan = man;
          try {
            const token = await mint();
            if (man === forMan) heldToken = { man: forMan, token };
          } catch {
            // Call start and remint fall back to minting then.
          }
        };
        const takeToken = async (): Promise<string> => {
          if (heldToken?.man === man) {
            const { token } = heldToken;
            heldToken = null;
            return token;
          }
          heldToken = null;
          return mint();
        };
        void premint();

        const liveStatus = () => {
          const turn = lastTurnMs ? ` · last reply ${(lastTurnMs / 1000).toFixed(1)}s` : "";
          const elapsed = callStartedAt ? formatClock(Date.now() - callStartedAt) : "0:00";
          return `Live ${elapsed}${turn} · idle ends in ${formatClock(idle.remainingMs())} of silence`;
        };
        let statusTick: ReturnType<typeof setInterval> | undefined;
        const setLive = (value: boolean, label: string) => {
          live = value;
          connecting = false;
          status.textContent = label;
          status.classList.toggle("live", value);
          call.classList.toggle("end", value);
          call.setAttribute("aria-label", value ? "End call" : "Start call");
          call.disabled = false;
          for (const chip of chips) chip.disabled = value;
          mute.disabled = !value;
          typeInput.disabled = !value;
          typeSend.disabled = !value;
          if (statusTick) clearInterval(statusTick);
          statusTick = undefined;
          if (value) {
            idle.arm();
            statusTick = setInterval(() => { if (live && !reminting) status.textContent = liveStatus(); }, 1000);
          } else {
            idle.cancel();
          }
        };

        // Idle ends the call after 300s without SDK speech or
        // talk-stream activity — nothing else re-arms it.
        const idle = new IdleTimer(IDLE_MS, () => {
          toFrame({ type: "anam:stop" });
          endCall("idle");
        });

        const writeRecord = (kind: "start" | "end", reason?: string) => {
          const payload =
            kind === "start"
              ? { kind, persona: man, sessionKey }
              : {
                  kind,
                  persona: man,
                  sessionKey,
                  durationSec: callStartedAt ? (Date.now() - callStartedAt) / 1000 : 0,
                  reason: reason ?? "unknown",
                  transcript: (localLines.join("\n") || formatTranscript(segments, manLabel)).slice(0, 11_000),
                  anamSessionIds: segments.map((s) => s.sessionId).filter(Boolean),
                };
          feature.invoke("handover", payload).catch((error) => {
            caption.textContent = `Call record failed: ${String(error)}`;
          });
        };

        // Every end writes the record, whatever the reason.
        const endCall = (reason: string, label?: string) => {
          if (recordWritten && !live && !connecting) return;
          const wasInCall = live || connecting || !recordWritten;
          reminting = false;
          setLive(false, label ?? `Call ended (${reason})`);
          if (wasInCall && !recordWritten) {
            recordWritten = true;
            writeRecord("end", reason);
          }
          resend.clear();
        };

        const speak = (text: string, turnId?: string) => {
          resend.noteTalk(text);
          localLines.push(`${manLabel}: ${text}`);
          caption.textContent = `${manLabel}: ${text}`;
          if (turnId) toFrame({ type: "anam:talk-chunk", turnId, text, end: true });
          else toFrame({ type: "anam:talk", text });
        };

        // Owner spoke over the agent: cut persona speech in the
        // frame, abort the in-flight reply turn, drop queued STT.
        // The utterance that caused this becomes the next turn
        // when its transcript lands.
        const interruptActive = () => {
          const cancelled = gate.interrupt();
          toFrame({ type: "anam:interrupt" });
          if (cancelled) {
            void feature.invoke("interrupt", { persona: man, sessionKey, turnId: cancelled }).catch(() => {});
          }
        };

        const answerTurn = async (text: string) => {
          caption.textContent = `You: ${text}`;
          localLines.push(`You: ${text}`);
          let next: string | null = text;
          while (next) {
            const turnId = `turn-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
            if (gate.submit(turnId, next) === "queued") return;
            streamedByTurn.set(turnId, "");
            try {
              const reply = await feature.invoke("reply", { text: next, persona: man, sessionKey, turnId });
              if (!gate.isCancelled(turnId) && reply.text) {
                const streamed = streamedByTurn.get(turnId) ?? "";
                // Sentences already spoken; speak only what the
                // final text adds beyond them, never twice.
                const norm = (t: string) => t.replace(/\s+/g, " ").trim();
                const rest = streamed && norm(reply.text).startsWith(norm(streamed))
                  ? norm(reply.text).slice(norm(streamed).length).trim()
                  : streamed && norm(streamed).includes(norm(reply.text))
                    ? ""
                    : reply.text;
                if (rest) speak(rest, turnId);
                else toFrame({ type: "anam:talk-end", turnId });
              }
            } catch (error) {
              if (!gate.isCancelled(turnId)) caption.textContent = String(error);
            } finally {
              streamedByTurn.delete(turnId);
            }
            // STT that queued during the turn runs as ONE merged
            // next turn; interruption already dropped it if stale.
            next = gate.finish(turnId);
            if (next) {
              caption.textContent = `You: ${next}`;
              localLines.push(`You: ${next}`);
            }
          }
        };
        feature.on("reply_chunk", ({ turnId, text }) => {
          if (!streamedByTurn.has(turnId) || !text?.trim() || gate.isCancelled(turnId)) return;
          streamedByTurn.set(turnId, `${streamedByTurn.get(turnId)} ${text}`.trim());
          localLines.push(`${manLabel}: ${text}`);
          caption.textContent = `${manLabel}: ${text}`;
          toFrame({ type: "anam:talk-chunk", turnId, text, end: false });
        });

        const startWithToken = (token: string) => {
          connectStartedAt = Date.now();
          toFrame({ type: "anam:start", token });
        };

        const onMessage = async (event: MessageEvent) => {
          if (event.source !== frame.contentWindow) return;
          const data = event.data as {
            type?: string;
            text?: string;
            message?: string;
            sessionId?: string;
            reason?: string;
            details?: string;
            messages?: HistoryMessage[];
          };
          if (data.type === "anam:frame-ready") {
            frameOrigin = event.origin;
            frameReady = true;
            return;
          }
          if (!frameOrigin || event.origin !== frameOrigin) return;
          if (isSpeechActivity(data.type)) idle.reset();
          if (data.type === "anam:speech-started" && live) interruptActive();
          if (data.type === "anam:speech-ended") speechEndedAt = Date.now();
          if (data.type === "anam:connected") {
            sessionConnectedAt = Date.now();
            const wasRemint = reminting;
            reminting = false;
            segments.push({ sessionId: data.sessionId ?? "", messages: [] });
            if (!live) {
              setLive(true, "Live");
              caption.textContent = `You're talking to ${manLabel}. Just speak.`;
              writeRecord("start");
            }
            const connectMs = connectStartedAt ? Date.now() - connectStartedAt : 0;
            status.textContent = `Live ${formatClock(Date.now() - callStartedAt)} · face in ${(connectMs / 1000).toFixed(1)}s`;
            void premint();
            const again = resend.takeForNewSession();
            if (wasRemint && again) speak(again);
          } else if (data.type === "anam:history" && data.messages) {
            const segment = segments[segments.length - 1];
            if (segment) segment.messages = data.messages;
            else segments.push({ sessionId: "", messages: data.messages });
          } else if (data.type === "anam:user" && data.text) {
            await answerTurn(data.text);
          } else if (data.type === "anam:talk-sent") {
            if (speechEndedAt) {
              lastTurnMs = Date.now() - speechEndedAt;
              speechEndedAt = 0;
            }
            if (live && !reminting) status.textContent = liveStatus();
          } else if (data.type === "anam:interrupted") {
            interruptActive();
            caption.textContent = `${caption.textContent} [interrupted]`;
          } else if (data.type === "anam:delivery-failed") {
            if (resend.deliveryFailed(reminting)) {
              caption.textContent = "Reply will be re-sent on the new session…";
            } else if (live) {
              caption.textContent = "Reply was not delivered to the face.";
            }
          } else if (data.type === "anam:ended") {
            // Only a server close (cap / account switch) remints,
            // with the pre-minted token; the frame tears the old
            // client down. Every other close ends the call.
            if ((live || connecting) && shouldRemint(data.reason, sessionConnectedAt ? Date.now() - sessionConnectedAt : 0, data.details)) {
              reminting = true;
              status.textContent = "Reconnecting…";
              try {
                startWithToken(await takeToken());
              } catch (error) {
                endCall(`remint failed: ${String(error)}`, "Call failed");
              }
            } else if (live || connecting) {
              endCall(data.details ? `${data.reason}: ${data.details}` : (data.reason ?? "closed"));
            }
          } else if (data.type === "anam:stopped") {
            // Owner stop already ended the call locally; an idle
            // stop likewise. Nothing to do twice.
            if (live || connecting) endCall("owner");
          } else if (data.type === "anam:error") {
            endCall(`error: ${data.message ?? "unknown"}`, "Call failed");
            caption.textContent = data.message ?? "Call failed.";
          }
        };
        window.addEventListener("message", onMessage);

        call.onclick = async () => {
          if (live || connecting) {
            toFrame({ type: "anam:stop" });
            endCall("owner", "Not in a call");
            caption.textContent = "";
            return;
          }
          call.disabled = true;
          connecting = true;
          status.textContent = "Connecting…";
          caption.textContent = "";
          segments = [];
          localLines = [];
          sessionConnectedAt = 0;
          recordWritten = false;
          resend.clear();
          lastTurnMs = 0;
          callStartedAt = Date.now();
          try {
            if (!frameReady) throw new Error("call frame not ready yet");
            if (!heldToken) status.textContent = "Asking supply for a session…";
            const token = await takeToken();
            status.textContent = "Starting face…";
            startWithToken(token);
            setTimeout(() => {
              if (connecting && !live) {
                toFrame({ type: "anam:stop" });
                endCall("face did not connect in 30s", "Call failed");
                caption.textContent = "Face did not connect in 30s (mic permission or Anam session).";
              }
            }, 30_000);
          } catch (error) {
            endCall(`start failed: ${String(error)}`, "Call failed");
            caption.textContent = String(error);
          }
        };

        return {
          dispose: () => {
            window.removeEventListener("message", onMessage);
            if (live || connecting) {
              toFrame({ type: "anam:stop" });
              endCall("panel closed");
            } else {
              idle.cancel();
              if (statusTick) clearInterval(statusTick);
            }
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
