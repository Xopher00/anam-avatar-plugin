// Server-side brain: Anam runs the conversation. This page is a
// front end only — persona picker, video, microphone, transcript,
// typed input, and rejoining when a session hits its cap.
//
// Connect is Anam's documented SDK setup: session token minted
// server-side, createClient(sessionToken), streamToVideoElement,
// SESSION_READY is the live signal. Lifecycle mechanics are XState's;
// rejoin backoff is p-retry's. No hand-rolled flags or timers.
import { useEffect, useState, useSyncExternalStore } from "react";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import {
  AnamEvent, ConnectionClosedCode, createClient,
  type AnamClient, type Message,
} from "@anam-ai/js-sdk";
import type { Remote } from "comlink";
import { cn } from "cn";
import { assign, fromPromise, setup } from "xstate";
import { useMachine } from "@xstate/react";
import pRetry from "p-retry";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { Button } from "@/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import type { Host, Opening, Orientation } from "../host.js";
import type { PersonaRecord } from "../personas.js";
import { VERSION } from "../version.js";
import { PersonaSheet } from "./persona-form.js";
import { PictureBox, onOrientation, orientation } from "./picture-box.js";

const useLastPersona = create<{ id?: string; choose: (id: string) => void }>()(
  persist(
    (set) => ({ choose: (id) => set({ id }) }),
    { name: "anam-avatar.persona" },
  ),
);

type CallEvent =
  | { type: "START"; persona: PersonaRecord; shape: Orientation }
  | { type: "STOP" }
  | { type: "CLIENT"; client: AnamClient }
  | { type: "IDLE_VIDEO"; url: string }
  | { type: "HISTORY"; history: Message[] }
  | { type: "PERSONA_SPEAKING" }
  | { type: "USER_STARTED" }
  | { type: "USER_ENDED" }
  | { type: "WARNING"; text: string }
  | { type: "CLOSED"; code: ConnectionClosedCode; details?: string }
  | { type: "MUTE_TOGGLE" }
  | { type: "SEND"; text: string };

interface CallContext {
  host: Remote<Host>;
  persona?: PersonaRecord;
  shape: Orientation;
  client?: AnamClient;
  status: string;
  messages: Message[];
  baseMessages: Message[];
  muted: boolean;
  idleVideoUrl?: string;
  rejoins: number;
  replied: boolean;
  wasLive: boolean;
}

const MAX_REJOINS = 10;

/** One connect attempt. Resolves on SESSION_READY, rejects if the
 *  session closes or streaming fails before that. SDK events after
 *  ready keep flowing to the machine through `send`. */
async function connectOnce(
  host: Remote<Host>, persona: PersonaRecord, shape: Orientation,
  send: (event: CallEvent) => void,
): Promise<string> {
  const { sessionToken, idleVideoUrl } = await host.startSession({ persona: persona.id, orientation: shape });
  if (idleVideoUrl) send({ type: "IDLE_VIDEO", url: idleVideoUrl });
  const client = createClient(sessionToken);
  send({ type: "CLIENT", client });
  void host.log(`joining ${persona.id}`);
  return new Promise<string>((resolve, reject) => {
    let ready = false;
    client.addListener(AnamEvent.SESSION_READY, (id: string) => {
      ready = true;
      host.sessionOpened(id);
      void host.log(`live ${persona.id} ${id}`);
      resolve(id);
    });
    client.addListener(AnamEvent.MESSAGE_HISTORY_UPDATED, (history: Message[]) =>
      send({ type: "HISTORY", history }));
    client.addListener(AnamEvent.MESSAGE_STREAM_EVENT_RECEIVED, () =>
      send({ type: "PERSONA_SPEAKING" }));
    client.addListener(AnamEvent.USER_SPEECH_STARTED, () => send({ type: "USER_STARTED" }));
    client.addListener(AnamEvent.USER_SPEECH_ENDED, () => send({ type: "USER_ENDED" }));
    client.addListener(AnamEvent.SERVER_WARNING, (text: string) => {
      void host.log(`server warning: ${text}`);
      send({ type: "WARNING", text });
    });
    client.addListener(AnamEvent.CONNECTION_CLOSED, (code: ConnectionClosedCode, details?: string) => {
      void host.log(`closed ${persona.id}: ${code}${details ? ` ${details}` : ""}`);
      if (ready) send({ type: "CLOSED", code, details });
      else reject(new Error(`Could not connect: ${code}`));
    });
    client.streamToVideoElement("anam-live").catch(reject);
  });
}

/** End whatever session the SDK still holds, then local teardown. */
function hangUp(context: CallContext) {
  const { client, host } = context;
  if (!client) return;
  const sessionId = client.getActiveSessionId();
  void client.stopStreaming().catch(() => {});
  if (sessionId) void host.endSession(sessionId).catch(() => {});
}

const callMachine = setup({
  types: {} as { context: CallContext; events: CallEvent; input: { host: Remote<Host> } },
  actors: {
    join: fromPromise(async ({ input }: {
      input: {
        host: Remote<Host>; persona: PersonaRecord; shape: Orientation;
        retries: number; send: (event: CallEvent) => void;
      };
    }) => pRetry(
      () => connectOnce(input.host, input.persona, input.shape, input.send),
      {
        retries: input.retries,
        minTimeout: 2000,
        maxTimeout: 30000,
        factor: 2,
        onFailedAttempt: (error) => {
          void input.host.log(`join attempt failed: ${String(error)}`);
        },
      },
    )),
  },
  guards: {
    // Rejoin only a live session the server closed (the cap) after
    // the persona actually replied, bounded. Engine close before a
    // reply is a failure, not a rejoin.
    canRejoin: ({ context, event }) =>
      event.type === "CLOSED" &&
      event.code === ConnectionClosedCode.SERVER_CLOSED_CONNECTION &&
      context.wasLive && context.replied && context.rejoins < MAX_REJOINS,
  },
  actions: {
    hangUp: ({ context }) => hangUp(context),
  },
}).createMachine({
  id: "call",
  initial: "idle",
  context: ({ input }) => ({
    host: input.host,
    shape: "portrait",
    status: "Not in a call",
    messages: [],
    baseMessages: [],
    muted: false,
    rejoins: 0,
    replied: false,
    wasLive: false,
  }),
  on: {
    CLIENT: { actions: assign({ client: ({ event }) => event.client }) },
    IDLE_VIDEO: { actions: assign({ idleVideoUrl: ({ event }) => event.url }) },
    HISTORY: {
      actions: assign({
        messages: ({ context, event }) => [...context.baseMessages, ...event.history],
        replied: ({ context, event }) =>
          context.replied || event.history.some((message) => message.role !== "user"),
      }),
    },
    WARNING: { actions: assign({ status: ({ event }) => event.text }) },
  },
  states: {
    idle: {
      on: {
        START: {
          target: "joining",
          actions: assign({
            persona: ({ event }) => event.persona,
            shape: ({ event }) => event.shape,
            status: "Connecting…",
            messages: [],
            baseMessages: [],
            rejoins: 0,
            replied: false,
            wasLive: false,
            client: undefined,
          }),
        },
      },
    },
    joining: {
      invoke: {
        src: "join",
        input: ({ context, self }) => ({
          host: context.host,
          persona: context.persona!,
          shape: context.shape,
          retries: 0,
          send: (event: CallEvent) => self.send(event),
        }),
        onDone: {
          target: "live",
          actions: assign({ status: "Listening", wasLive: true }),
        },
        onError: {
          target: "idle",
          actions: [
            "hangUp",
            assign({
              status: ({ event }) => String((event as { error: unknown }).error),
              client: undefined,
            }),
          ],
        },
      },
      after: {
        20000: {
          target: "idle",
          actions: ["hangUp", assign({ status: "Connect timed out", client: undefined })],
        },
      },
      on: {
        STOP: { target: "idle", actions: ["hangUp", assign({ status: "Not in a call", client: undefined })] },
      },
    },
    live: {
      entry: assign(({ context }) => ({
        // Reapply mute to each new client; SDK state is the truth.
        muted: context.muted && context.client
          ? context.client.muteInputAudio().isMuted
          : context.muted,
      })),
      on: {
        PERSONA_SPEAKING: { actions: assign({ status: "Speaking", replied: true }) },
        USER_STARTED: { actions: assign({ status: "Hearing you" }) },
        USER_ENDED: { actions: assign({ status: "Thinking…" }) },
        MUTE_TOGGLE: {
          actions: assign({
            muted: ({ context }) => {
              if (!context.client) return context.muted;
              return (context.muted
                ? context.client.unmuteInputAudio()
                : context.client.muteInputAudio()).isMuted;
            },
          }),
        },
        SEND: {
          actions: assign({
            status: ({ context, event }) => {
              if (!context.client?.isStreaming()) return "Not connected";
              try {
                context.client.sendUserMessage(event.text);
                return "Thinking…";
              } catch (error) {
                return String(error);
              }
            },
          }),
        },
        CLOSED: [
          {
            guard: "canRejoin",
            target: "rejoining",
            actions: [
              "hangUp",
              assign({
                status: "One moment…",
                baseMessages: ({ context }) => context.messages,
                rejoins: ({ context }) => context.rejoins + 1,
                replied: false,
                wasLive: false,
                client: undefined,
              }),
            ],
          },
          {
            target: "idle",
            actions: [
              "hangUp",
              assign({
                status: ({ context, event }) =>
                  context.wasLive ? "Call ended" : `Could not connect: ${event.code}`,
                client: undefined,
              }),
            ],
          },
        ],
        STOP: { target: "idle", actions: ["hangUp", assign({ status: "Not in a call", client: undefined })] },
      },
    },
    rejoining: {
      invoke: {
        src: "join",
        input: ({ context, self }) => ({
          host: context.host,
          persona: context.persona!,
          shape: context.shape,
          retries: MAX_REJOINS - context.rejoins,
          send: (event: CallEvent) => self.send(event),
        }),
        onDone: {
          target: "live",
          actions: assign({ status: "Listening", wasLive: true }),
        },
        onError: {
          target: "idle",
          actions: [
            "hangUp",
            assign({
              status: ({ event }) => String((event as { error: unknown }).error),
              client: undefined,
            }),
          ],
        },
      },
      on: {
        STOP: { target: "idle", actions: ["hangUp", assign({ status: "Not in a call", client: undefined })] },
      },
    },
  },
});

function Call({ host, opening }: { host: Remote<Host>; opening: Opening }) {
  const list = useQuery({ queryKey: ["personas"], queryFn: () => host.personas(), staleTime: Infinity });
  const agents = useQuery({ queryKey: ["agents"], queryFn: () => host.agentIds(), staleTime: Infinity });
  const personas = list.data ?? [];
  const lastId = useLastPersona((state) => state.id);
  const chooseId = useLastPersona((state) => state.choose);
  const chosen = personas.find((p) => p.id === lastId && p.enabled)
    ?? personas.find((p) => p.enabled);
  const [editing, setEditing] = useState<{ persona?: PersonaRecord }>();
  const [typed, setTyped] = useState("");
  const shape = useSyncExternalStore(onOrientation, orientation);
  const [state, send] = useMachine(callMachine, { input: { host } });
  const { status, messages, muted, idleVideoUrl } = state.context;
  const inCall = !state.matches("idle");
  const live = state.matches("live");

  useEffect(() => () => { send({ type: "STOP" }); }, [send]);
  useEffect(() => {
    if (opening.startAtOnce && chosen && state.matches("idle")) {
      send({ type: "START", persona: chosen, shape });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opening.startAtOnce, chosen?.id]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-0 flex-1 justify-center p-2">
        <PictureBox shape={shape} inCall={inCall} live={live} idleVideoUrl={idleVideoUrl}>
          {inCall && messages.length > 0 && (
            // Reversed, the browser keeps the newest line in view.
            <div className="absolute inset-x-0 bottom-0 flex max-h-2/5 flex-col-reverse overflow-y-auto bg-black/50 px-4 py-2 text-sm text-white">
              <div>
                {messages.map((message, index) => (
                  <p key={index} className={cn("py-1", message.role === "user" ? "text-right" : "")}>{message.content}</p>
                ))}
              </div>
            </div>
          )}
        </PictureBox>
      </div>
      <footer className="flex shrink-0 flex-col items-center gap-3 px-3 pt-1 pb-4">
        <div className="flex h-8 items-center gap-3">
          <h1 className="font-semibold">{chosen?.label ?? "Video call"}</h1>
          <p role="status" className="text-sm text-muted-foreground">{status}</p>
        </div>
        {inCall ? (
          <div className="flex items-center gap-3">
            <Button variant="secondary" className="rounded-full" onClick={() => send({ type: "MUTE_TOGGLE" })}>
              {muted ? "Unmute" : "Mute"}
            </Button>
            <form onSubmit={(event) => {
              event.preventDefault();
              if (typed.trim()) send({ type: "SEND", text: typed.trim() });
              setTyped("");
            }}>
              <input value={typed} onChange={(event) => setTyped(event.target.value)} placeholder="Type instead"
                className="h-10 rounded-full border bg-transparent px-4" />
            </form>
            <Button variant="destructive" className="rounded-full" onClick={() => send({ type: "STOP" })}>End call</Button>
          </div>
        ) : (
          <>
            <nav aria-label="Personas" className="flex max-w-full items-center gap-2">
              <ToggleGroup type="single" variant="outline" size="lg" spacing={2} value={chosen?.id ?? ""}
                onValueChange={(id) => { if (id) chooseId(id); }}
                className="min-w-0 overflow-x-auto">
                {personas.map(({ id, label, enabled }) => (
                  <ToggleGroupItem key={id} value={id} className={cn(!enabled && "opacity-50")}>{label}</ToggleGroupItem>
                ))}
              </ToggleGroup>
              {chosen && <Button size="icon-lg" variant="ghost" aria-label="Edit this persona" onClick={() => setEditing({ persona: chosen })}>✎</Button>}
              <Button size="icon-lg" variant="ghost" aria-label="New persona" onClick={() => setEditing({})}>+</Button>
            </nav>
            {chosen && (
              <Button size="lg" className="rounded-full px-8"
                onClick={() => send({ type: "START", persona: chosen, shape })}>
                Call {chosen.label}
              </Button>
            )}
          </>
        )}
      </footer>
      <PersonaSheet open={!!editing} onClose={() => setEditing(undefined)} host={host} agentIds={agents.data ?? []}
        persona={editing?.persona}
        onSaved={(saved) => { setEditing(undefined); chooseId(saved.id); void list.refetch(); }} />
    </div>
  );
}

const queries = new QueryClient();

export function App({ host }: { host: Remote<Host> }) {
  const [opening, setOpening] = useState<Opening>();
  useEffect(() => { void host.open().then(setOpening); }, [host]);
  return (
    <main className="fixed inset-0 flex flex-col overflow-hidden">
      {opening && opening.version !== VERSION && <p role="alert" className="m-auto text-center">The plugin was updated. Close OpenClaw and open it again.</p>}
      {opening?.version === VERSION && <QueryClientProvider client={queries}><Call host={host} opening={opening} /></QueryClientProvider>}
    </main>
  );
}
