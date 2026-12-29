import { createVoiceSession, type RealtimeVoiceAdapter, type VoiceSessionHelpers } from "@assistant-ui/react";
import type { CallEvent, Transcript } from "./machine.js";

/** Lets assistant-ui's voice controls and chat drive the call. One of its sessions is a whole call. */
export class CallVoice implements RealtimeVoiceAdapter {
  start = () => {};
  private session: VoiceSessionHelpers | undefined;

  private send: (event: CallEvent) => void;
  constructor(send: (event: CallEvent) => void) {
    this.send = send;
  }

  connect(options: { abortSignal?: AbortSignal }) {
    return createVoiceSession(options, async (session) => {
      this.session = session;
      this.start();
      return {
        disconnect: () => this.send({ type: "end", reason: "ended by the caller" }),
        mute: () => this.send({ type: "mute", muted: true }),
        unmute: () => this.send({ type: "mute", muted: false }),
        sendText: (text) => this.send({ type: "type", text }),
      };
    });
  }

  write({ role, text, isFinal }: Transcript) {
    // An answer can fail or be stopped before its first word.
    if (text) this.session?.emitTranscript({ role, text, isFinal });
  }

  show({ inCall, live, speaking }: { inCall: boolean; live: boolean; speaking: boolean }) {
    if (!inCall) {
      this.session?.end("finished");
      this.session = undefined;
      return;
    }
    if (live) this.session?.setStatus({ type: "running" });
    this.session?.emitMode(speaking ? "speaking" : "listening");
  }
}
