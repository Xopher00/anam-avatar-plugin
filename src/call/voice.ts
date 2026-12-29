import { createVoiceSession, type RealtimeVoiceAdapter, type VoiceSessionHelpers } from "@assistant-ui/react";
import type { CallEvent } from "./machine.js";

/** Lets assistant-ui's voice controls and chat drive the call. One of its sessions is a whole call. */
export class CallVoice implements RealtimeVoiceAdapter {
  start = () => {};
  private session: VoiceSessionHelpers | undefined;

  constructor(private send: (event: CallEvent) => void) {}

  connect(options: { abortSignal?: AbortSignal }) {
    return createVoiceSession(options, async (session) => {
      this.session = session;
      this.start();
      return {
        disconnect: () => this.send({ type: "end", reason: "ended by the caller" }),
        mute: () => this.send({ type: "mute", muted: true }),
        unmute: () => this.send({ type: "mute", muted: false }),
        // Without it the chat refuses typed words. They reach the call as the chat's `onVoiceTranscript`.
        sendText: () => {},
      };
    });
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
