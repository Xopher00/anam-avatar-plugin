import pRetry from "p-retry";
import { and, assign, emit, fromPromise, setup, stateIn } from "xstate";
import type { RealtimeVoiceAdapter } from "@assistant-ui/react";
import type { Remote } from "comlink";
import { CallTiming } from "../call-timing.ts";
import type { AgentEvent, Host, Orientation, SessionToken } from "../host.js";
import type { PersonaRecord } from "../personas.js";
import { Agent } from "./agent.ts";
import { Anam, isConcurrencyRefusal, type AnamReport, type Microphone } from "./anam.ts";

// Anam's free plan ends a session at 180 s. From 135 s the change waits for a pause, until 170 s.
const CHANGE_FROM_MS = 135_000;
const CHANGE_LATEST_MS = 170_000;
const TOKEN_AHEAD_MS = 30_000;
// Provisional: no text for this long shows a notice only. Nothing is cancelled;
// a hard limit waits for timing logs from real calls.
const STALL_NOTICE_MS = 20_000;
const IDLE_MS = 300_000;
const NO_PICTURE_MS = 45_000;
const END_AT_SUPPLY_MS = 5_000;
// Anam session tokens and idle video links last an hour.
const TOKEN_MAX_AGE_MS = 50 * 60_000;
// A session that closes sooner is not replaced, so a broken service cannot use up tokens.
const HEALTHY_SESSION_MS = 60_000;

export type Persona = Pick<PersonaRecord, "id" | "label" | "agentId">;

export type Transcript = { type: "transcript" } & RealtimeVoiceAdapter.TranscriptItem;

type AnswerEvent =
  | { type: "answer.text"; piece: string }
  | { type: "answer.done" }
  | { type: "answer.failed"; message: string };

export type CallEvent =
  | AnamReport
  | AnswerEvent
  | { type: "choose"; persona: { id: string } }
  | { type: "token"; held: Held; token?: SessionToken }
  | { type: "start"; persona: Persona; sessionKey: string }
  | { type: "tap" }
  | { type: "type"; text: string }
  | { type: "cancel" }
  | { type: "mute"; muted: boolean }
  | { type: "end"; reason: string }
  | { type: "agent"; event: AgentEvent };

/** A token fetched when a persona is chosen, because its moving picture comes with it. */
interface Held { personaId: string; orientation: Orientation; at: number; token: Promise<SessionToken> }

interface Context {
  held?: Held;
  host: Remote<Host>;
  anam: Anam;
  agent: Agent;
  timing: CallTiming;
  orientation: () => Orientation;
  /** The shape of the pictures asked for last. */
  shape: Orientation;
  persona?: Persona;
  sessionKey: string;
  reply: string;
  muted: boolean;
  microphone: Microphone;
  hearing: boolean;
  idleVideoUrl?: string;
  faceState?: string;
  tool?: string;
  approval: boolean;
  startedAt: number;
  /** When Anam's clock for the running session began. */
  readyAt: number;
  sessionId: string;
  sessionIds: string[];
  changeReason: string;
  notice: string;
}
type Input = Pick<Context, "host" | "orientation">;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

// A token fixes the picture's shape, so one for another shape is of no use.
const usable = (held: Held | undefined, personaId: string, orientation: Orientation) =>
  held?.personaId === personaId && held.orientation === orientation && Date.now() - held.at < TOKEN_MAX_AGE_MS;

const machine = setup({
  types: { context: {} as Context, events: {} as CallEvent, emitted: {} as Transcript, input: {} as Input & { report: (event: CallEvent) => void; anam?: Anam; agent?: Agent } },
  actors: {
    open: fromPromise(async ({ input, signal }: { input: Context; signal: AbortSignal }) => {
      const { host, anam, timing, muted } = input;
      const { sessionToken } = await input.held!.token;
      timing.changeStep("tokenMs");
      // Supply makes every token good for three starts.
      await pRetry(() => anam.start(sessionToken, muted), {
        retries: 2, minTimeout: 3_000, factor: 2, signal,
        shouldRetry: ({ error }) => isConcurrencyRefusal(error),
        onFailedAttempt: ({ error }) => void host.log(`start refused: ${messageOf(error)}`),
      });
    }),
    close: fromPromise(async ({ input: { host, anam, timing, sessionId } }: { input: Context }) => {
      const stopped = anam.stop().catch(() => {}).then(() => timing.changeStep("oldClosedMs"));
      // Anam counts a stopped session for about 10 s more, unless supply ends it there.
      const ended = host.endSession(sessionId).then(
        () => timing.changeStep("supplyEndedMs"),
        (error) => void host.log(`session not ended at Anam: ${messageOf(error)}`),
      );
      const limit = new Promise((resolve) => { setTimeout(resolve, END_AT_SUPPLY_MS); });
      await Promise.all([stopped, Promise.race([ended, limit])]);
    }),
  },
  actions: {
    newChoice: assign({
      // Browsing personas costs no token: the cached idle video plays instead.
      persona: ({ context, event }) => (event.type === "choose" ? { ...context.persona!, ...event.persona } : context.persona),
      idleVideoUrl: undefined,
      faceState: undefined,
    }),
    /**
     * The one place that asks supply — and only when a call is about to start.
     * A persona chosen without calling shows the cached idle video; no token is
     * minted for looking.
     */
    hold: assign(({ context, event, self }) => {
      const { host } = context, orientation = context.orientation();
      const personaId = context.persona!.id;
      if (!usable(context.held, personaId, orientation)) {
        const held: Held = { personaId, orientation, at: Date.now(), token: host.startSession({ persona: personaId, orientation }) };
        held.token.then(
          (token) => self.send({ type: "token", held, token }),
          (error) => {
            void host.log(`no session token: ${messageOf(error)}`);
            self.send({ type: "token", held });
          },
        );
        return { held, shape: orientation };
      }
      return {};
    }),
    ask: ({ context, self, event }) => {
      if (event.type !== "anam.heard" && event.type !== "type") return;
      const turn = context.timing.startTurn(event.type === "type" ? "typed" : "spoken");
      if (event.type === "type") context.anam.dropAnswer();
      context.anam.startAnswer();
      context.agent.ask(event.text, { agentId: context.persona!.agentId, sessionKey: context.sessionKey }, {
        accepted: () => context.timing.turnStep("acceptedMs", turn),
        text: (piece) => self.send({ type: "answer.text", piece }),
        done: () => self.send({ type: "answer.done" }),
        failed: (message) => self.send({ type: "answer.failed", message }),
      });
    },
    newTurn: assign({ reply: "", notice: "" }),
    say: ({ context, event }) => {
      if (event.type !== "answer.text") return;
      context.timing.turnStep("firstTextMs");
      context.anam.say(event.piece);
    },
    showReply: emit(({ context }): Transcript => ({ type: "transcript", role: "assistant", text: context.reply })),
    endReply: emit(({ context }): Transcript => ({ type: "transcript", role: "assistant", text: context.reply, isFinal: true })),
    cancelAnswer: ({ context }) => {
      context.agent.cancel();
      context.anam.dropAnswer();
      context.timing.endTurn("stopped");
    },
    recordStart: ({ context }) => {
      if (context.sessionIds.length > 1) return;
      void context.host.follow(context.sessionKey).catch((error) => void context.host.log(`chat not followed: ${messageOf(error)}`));
      void context.host.record({ kind: "start", label: context.persona!.label, sessionKey: context.sessionKey });
    },
    // The agent goes on with its answer; it lands in the chat.
    hangUp: ({ context }) => {
      const { host, anam, timing, sessionId } = context;
      timing.endTurn("call ended");
      timing.endChange("call ended");
      void anam.stop().catch(() => {});
      if (sessionId) void host.endSession(sessionId).catch(() => {});
      void host.record({
        kind: "end", label: context.persona!.label, sessionKey: context.sessionKey,
        durationSec: (Date.now() - context.startedAt) / 1000,
        reason: context.notice.slice(0, 300),
        anamSessionIds: context.sessionIds.slice(-32),
      });
    },
  },
  guards: {
    healthy: ({ context }) => context.readyAt > 0 && Date.now() - context.readyAt >= HEALTHY_SESSION_MS,
    ofThisChat: ({ context, event }) => event.type === "agent" && event.event.sessionKey === context.sessionKey,
    toolStarts: ({ event }) => event.type === "agent" && event.event.stream === "item" && !!event.event.data?.name && event.event.data.phase !== "end",
    nobodySpeaks: and([stateIn({ call: { turn: "listening" } }), ({ context }) => !context.hearing]),
    // No notice while the user decides an approval, while a session change is under
    // way, or once any answer text has arrived.
    stallNoticeDue: and([
      stateIn({ call: { session: "live" } }),
      ({ context }) => !context.approval && context.reply === "" && context.notice !== "Still working…",
    ]),
  },
  delays: {
    untilToken: ({ context }) => Math.max(0, context.readyAt + CHANGE_FROM_MS - TOKEN_AHEAD_MS - Date.now()),
    untilChange: ({ context }) => Math.max(0, context.readyAt + CHANGE_FROM_MS - Date.now()),
    untilLatest: ({ context }) => Math.max(0, context.readyAt + CHANGE_LATEST_MS - Date.now()),
    stallNotice: STALL_NOTICE_MS,
    idle: IDLE_MS,
    noPicture: NO_PICTURE_MS,
  },
});

export const callMachine = machine.createMachine({
  context: ({ input }) => ({
    host: input.host,
    orientation: input.orientation,
    shape: input.orientation(),
    microphone: {}, hearing: false,
    anam: input.anam ?? new Anam(input.report),
    agent: input.agent ?? new Agent(),
    timing: new CallTiming(Date.now, (text) => void input.host.log(text)),
    sessionKey: "", reply: "", muted: false, approval: false,
    startedAt: 0, readyAt: 0, sessionId: "", sessionIds: [], changeReason: "", notice: "",
  }),
  initial: "idle",
  on: {
    token: {
      guard: ({ context, event }) => context.held === event.held,
      // In a call the picture stays: a new address for it would load it again while it covers a change.
      actions: assign(({ context, event: { token } }) => (token
        ? { idleVideoUrl: context.idleVideoUrl ?? token.idleVideoUrl, faceState: token.faceState }
        : { held: undefined })),
    },
    "anam.warning": { actions: ({ context, event }) => void context.host.log(`Anam warns: ${event.text}`) },
    "anam.overtaken": { actions: ({ context, event }) => void context.host.endSession(event.sessionId).catch(() => {}) },
    mute: {
      actions: [
        assign({ muted: ({ event }) => event.muted }),
        ({ event, context }) => context.anam.mute(event.muted),
      ],
    },
    "anam.microphone": {
      actions: [
        assign({ microphone: ({ event }) => event.microphone }),
        ({ event: { microphone }, context }) => void context.host.log(`microphone ${microphone.stream ? "given" : `refused: ${microphone.refused}`}`),
      ],
    },
  },
  states: {
    idle: {
      on: {
        // Browsing personas costs no token: the cached idle video plays instead.
        choose: { actions: "newChoice" },
        start: {
          target: "call",
          actions: assign(({ event }) => ({
            persona: event.persona, sessionKey: event.sessionKey, reply: "", notice: "", muted: false, microphone: {}, tool: undefined, approval: false,
            startedAt: Date.now(), readyAt: 0, sessionId: "", sessionIds: [], changeReason: "call start",
          })),
        },
      },
    },
    call: {
      type: "parallel",
      on: { end: { target: "hungUp",actions: assign({ notice: ({ event }) => event.reason }) } },
      states: {
        session: {
          initial: "opening",
          states: {
            opening: {
              entry: [({ context }) => context.timing.startChange(context.changeReason), "hold"],
              invoke: {
                src: "open",
                input: ({ context }) => context,
                onDone: { actions: assign({ held: undefined }) },
                onError: {
                  target: "#hung-up",
                  actions: assign({ held: undefined, notice: ({ event }) => `The call could not start: ${messageOf(event.error)}` }),
                },
              },
              after: { noPicture: { target: "#hung-up", actions: assign({ notice: "Anam's picture did not arrive in 45 seconds." }) } },
              on: { "anam.playing": "live", "anam.refused": "waitingForTap" },
            },
            // Browsers refuse a video with sound until the person taps this page.
            waitingForTap: {
              entry: ({ context }) => void context.host.log("the browser refused to start the live video; waiting for a tap"),
              after: { noPicture: { target: "#hung-up", actions: assign({ notice: "The call was not started with a tap." }) } },
              on: { tap: { actions: ({ context }) => void context.anam.play() }, "anam.playing": "live" },
            },
            live: {
              entry: ["recordStart", ({ context }) => context.timing.changeStep("pictureMs")],
              initial: "steady",
              after: {
                untilToken: { actions: "hold" },
                untilLatest: { target: "closing", actions: assign({ changeReason: "no pause found" }) },
              },
              states: {
                steady: { after: { untilChange: [
                  { guard: "nobodySpeaks", target: "#closing", actions: assign({ changeReason: "in a pause" }) },
                  { target: "due" },
                ] } },
                due: { on: { "anam.spoken": { target: "#closing", actions: assign({ changeReason: "after an answer" }) } } },
              },
            },
            closing: {
              id: "closing",
              invoke: { src: "close", input: ({ context }) => context, onDone: "opening", onError: "opening" },
            },
          },
          on: {
            "anam.ready": {
              actions: [
                ({ context, event }) => {
                  context.timing.changeStep("readyMs");
                  void context.host.sessionOpened(event.sessionId);
                },
                assign(({ context, event }) => ({
                  hearing: false, readyAt: Date.now(), sessionId: event.sessionId, sessionIds: [...context.sessionIds, event.sessionId],
                })),
              ],
            },
            "anam.closed": [
              { guard: "healthy", target: ".closing", actions: assign({ changeReason: ({ event }) => `closed by Anam: ${event.reason}` }) },
              { target: "#hung-up", actions: assign({ notice: ({ event }) => `Anam ended the call: ${event.reason}` }) },
            ],
            "anam.noChannel": {
              target: "#hung-up",
              actions: assign({ notice: "Anam's call channel never opened, so the call ended." }),
            },
          },
        },
        turn: {
          initial: "listening",
          on: {
            "anam.heard": {
              target: ".thinking",
              actions: [emit(({ event }) => ({ type: "transcript", role: "user", text: event.text, isFinal: true })), "newTurn", "ask"],
            },
            type: { target: ".thinking", actions: ["newTurn", "ask"] },
            agent: {
              guard: and(["ofThisChat", "toolStarts"]), target: ".thinking",
              actions: assign({ tool: ({ event }) => event.event.data?.name }),
            },
            "anam.undelivered": { target: ".listening", actions: assign({ notice: "Part of the answer was not spoken. It is in the chat." }) },
            cancel: { target: ".listening", actions: ["cancelAnswer", "endReply"] },
            "anam.speechStarted": { actions: [assign({ hearing: true }), ({ context }) => context.timing.speechStarted()] },
            "anam.speechEnded": { actions: [assign({ hearing: false }), ({ context }) => context.timing.speechEnded()] },
            "answer.failed": {
              target: ".listening",
              actions: ["endReply", assign({ notice: ({ event }) => `No answer: ${event.message}`, tool: undefined, approval: false })],
            },
            "answer.text": { actions: ["say", assign(({ context, event }) => ({
              reply: context.reply + event.piece,
              ...(context.notice === "Still working…" ? { notice: "" } : {}),
            })), "showReply"] },
            "answer.done": { actions: ["endReply", assign({ tool: undefined, approval: false }), ({ context }) => context.anam.completeAnswer()] },
          },
          states: {
            listening: { on: { "anam.speaks": "speaking" } },
            thinking: {
              after: {
                // Blocked by approval or a session change: wait again rather than
                // firing late the moment either clears.
                stallNotice: [
                  { guard: "stallNoticeDue", actions: [
                    assign({ notice: "Still working…" }),
                    ({ context }) => void context.host.log(`turn still working: no text after ${STALL_NOTICE_MS}ms`),
                  ] },
                  { target: "thinking", reenter: true },
                ],
              },
              on: {
                "anam.speaks": { target: "speaking", actions: ({ context }) => context.timing.personaSpeaks() },
                "anam.spoken": "listening",
                agent: {
                  guard: "ofThisChat",
                  // A sign of life restarts the notice wait.
                  target: "thinking", reenter: true,
                  actions: assign(({ event }) => {
                    const { stream, data } = event.event;
                    if (stream === "lifecycle" && data?.phase === "waiting-approval") return { approval: true };
                    if (stream === "lifecycle" && data?.phase === "approval-resolved") return { approval: false };
                    if (stream !== "item" || !data?.name) return {};
                    return { tool: data.phase === "end" ? undefined : data.name };
                  }),
                },
              },
            },
            speaking: {
              on: {
                "anam.spoken": "listening",
                "anam.pauses": "thinking",
                "anam.interrupted": "listening",
              },
            },
          },
        },
        activity: {
          initial: "active",
          states: {
            active: {
              after: { idle: { target: "#hung-up", actions: assign({ notice: "The call ended after 5 minutes of silence." }) } },
              on: {
                "anam.speechStarted": { target: "active", reenter: true },
                "anam.speaks": { target: "active", reenter: true },
                agent: { guard: and(["ofThisChat", "toolStarts"]), actions: ({ context }) => context.anam.endMessage() },
                type:{ target: "active", reenter: true },
              },
            },
          },
        },
      },
    },
    // Not an exit action of `call`: that runs before the reason is written.
    hungUp: { id: "hung-up", entry: "hangUp", always: "idle" },
  },
});
