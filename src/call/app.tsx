import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { AssistantRuntimeProvider, useExternalStoreRuntime, type ThreadMessage } from "@assistant-ui/react";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { useMachine } from "@xstate/react";
import { proxy, type Remote } from "comlink";
import { cn } from "cn";
import { MessageSquareTextIcon, PencilIcon, PlusIcon, SquareIcon, Volume2Icon } from "lucide-react";
import { Thread } from "@/components/assistant-ui/elements/thread.aui";
import { TooltipIconButton } from "@/components/assistant-ui/elements/tooltip-icon-button";
import { VoiceConnectButton, VoiceDisconnectButton, VoiceMuteButton } from "@/components/assistant-ui/elements/voice.aui";
import { BarVisualizer } from "@/components/ui/bar-visualizer";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import type { Host, Opening } from "../host.js";
import type { PersonaRecord } from "../personas.js";
import { VERSION } from "../version.js";
import { callMachine, type CallEvent, type Persona } from "./machine.js";
import { PersonaSheet } from "./persona-form.js";
import { PictureBox, onOrientation, orientation } from "./picture-box.js";
import { CallVoice } from "./voice.js";

const LAST_PERSONA = "anam-avatar.persona";
const FACE_NOTES: Record<string, string> = {
  seeding: "Stock face: this persona's own face is still being made.",
  failed: "Stock face: this persona's own face could not be made.",
  stock: "Stock face: no face of its own has been made for this persona yet.",
};

// assistant-ui keeps the words of a call itself.
const NO_MESSAGES: ThreadMessage[] = [];

function lastPersona(): Persona | undefined {
  try {
    const { id, label, agentId } = JSON.parse(localStorage.getItem(LAST_PERSONA) ?? "") as Partial<Persona>;
    return id && label && agentId ? { id, label, agentId } : undefined;
  } catch {
    return undefined;
  }
}

function whyUnusable(chosen: Persona | undefined, record: PersonaRecord | undefined, agentIds: string[] | undefined, loading: boolean) {
  if (loading || (chosen && !agentIds)) return "The personas are still loading.";
  if (!chosen) return "There is no persona to call. Create one with +.";
  if (record && !record.enabled) return `${chosen.label} is switched off. Edit it to switch it on.`;
  if (!agentIds!.includes(chosen.agentId)) return `${chosen.label} is answered by the agent "${chosen.agentId}", and OpenClaw has no such agent.`;
  return "";
}

function usePersonas(host: Remote<Host>, chatAgent: string) {
  // The supply takes some seconds for its list, and a call to the last persona need not wait for it.
  const [last, setLast] = useState(lastPersona);
  const list = useQuery({ queryKey: ["personas"], queryFn: () => host.personas(), staleTime: Infinity });
  const agents = useQuery({ queryKey: ["agents"], queryFn: () => host.agentIds(), staleTime: Infinity });
  const personas = list.data ?? [], enabled = personas.filter((persona) => persona.enabled);
  const record = personas.find(({ id }) => id === last?.id)
    ?? enabled.find(({ id }) => id === chatAgent) ?? enabled.find(({ agentId }) => agentId === chatAgent) ?? enabled[0];
  const chosen: Persona | undefined = list.isSuccess ? record : last;
  const choose = ({ id, label, agentId }: Persona) => {
    localStorage.setItem(LAST_PERSONA, JSON.stringify({ id, label, agentId }));
    setLast({ id, label, agentId });
  };
  // The cached idle video of the chosen persona, if a call has been made on this agent
  // before. Local file, no token: browsing personas mints nothing.
  const cachedIdle = chosen ? `/plugins/anam-avatar/call/face/${encodeURIComponent(chosen.id)}.mp4` : undefined;
  const face = useQuery({
    queryKey: ["face", chosen?.id],
    queryFn: async () => {
      if (!chosen) return undefined;
      const answer = await fetch(cachedIdle!, { method: "HEAD" });
      return answer.ok ? cachedIdle : undefined;
    },
    enabled: !!chosen,
    staleTime: Infinity,
  });
  const idleVideoUrl = face.data ?? undefined;
  const failed = agents.error ?? (chosen ? null : list.error);
  const unusable = failed ? `The personas could not be loaded: ${failed.message}`
    : whyUnusable(chosen, record, agents.data, list.isPending && !last);
  return { personas, agentIds: agents.data ?? [], record, chosen, choose, idleVideoUrl, refetchFace: face.refetch, unusable, refetch: list.refetch };
}

function useCall(host: Remote<Host>) {
  const send = useRef<(event: CallEvent) => void>(() => {});
  const [state, dispatch, actor] = useMachine(callMachine, { input: { host, orientation, report: (event) => send.current(event) } });
  send.current = dispatch;
  useEffect(() => {
    void host.onAgentEvent(proxy((event) => send.current({ type: "agent", event })));
  }, [host]);

  const { context } = state;
  const inCall = state.matches("call");
  const live = state.matches({ call: { session: "live" } });
  const thinking = state.matches({ call: { turn: "thinking" } });
  const speaking = state.matches({ call: { turn: "speaking" } });
  const waitingForTap = state.matches({ call: { session: "waitingForTap" } });
  const { hearing, microphone: { refused, stream } } = context;
  const status = !inCall ? "Not in a call"
    : waitingForTap ? "Tap to start"
    : !live ? (context.sessionIds.length > 0 ? "One moment…" : "Connecting…")
    : hearing ? "Hearing you"
    : context.approval ? "Waiting for your approval in the chat"
    : thinking ? (context.tool ? `Working: ${context.tool}` : "Thinking…")
    : speaking ? "Speaking"
    : context.muted ? "Microphone is off"
    : refused ? "No microphone"
    : stream ? "Listening" : "Waiting for the microphone";
  const bars: "connecting" | "listening" | "speaking" | "thinking" =
    !live ? "connecting" : hearing ? "listening" : thinking ? "thinking" : speaking ? "speaking" : "listening";
  return { context, dispatch, actor, inCall, live, speaking, answering: thinking || speaking, waitingForTap, status, bars };
}

function Personas({ personas, chosen, choose, edit }: {
  personas: PersonaRecord[]; chosen?: PersonaRecord; choose(persona: Persona): void; edit(persona?: PersonaRecord): void;
}) {
  const pick = (picked: string) => {
    const persona = personas.find(({ id }) => id === picked);
    if (persona) choose(persona);
  };
  return (
    <nav aria-label="Personas" className="flex max-w-full items-center gap-2">
      <ToggleGroup type="single" variant="outline" size="lg" spacing={2} value={chosen?.id ?? ""} onValueChange={pick} className="min-w-0 overflow-x-auto">
        {personas.map(({ id, label, enabled }) => <ToggleGroupItem key={id} value={id} className={cn(!enabled && "opacity-50")}>{label}</ToggleGroupItem>)}
      </ToggleGroup>
      {chosen && <Button size="icon-lg" variant="ghost" aria-label="Edit this persona" onClick={() => edit(chosen)}><PencilIcon /></Button>}
      <Button size="icon-lg" variant="ghost" aria-label="New persona" onClick={() => edit()}><PlusIcon /></Button>
    </nav>
  );
}

const CHAT_PARTS = {
  Welcome: () => <p className="mb-6 px-2 text-muted-foreground">What is said in the call appears here. You can type too.</p>,
};

function ChatSheet({ open, onClose, upright, name, status }: { open: boolean; onClose(): void; upright: boolean; name: string; status: string }) {
  return (
    <Sheet modal={false} open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <SheetContent side={upright ? "bottom" : "right"} className={cn("gap-0", upright ? "h-[max(60dvh,min(100dvh,24rem))] rounded-t-2xl" : "sm:max-w-md")}
        onOpenAutoFocus={(event) => event.preventDefault()} onInteractOutside={(event) => event.preventDefault()}>
        <SheetHeader className="flex-row items-baseline gap-3 border-b py-3 pr-12">
          <SheetTitle>{name}</SheetTitle>
          <SheetDescription>{status}</SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 [&_.aui-composer-add-attachment]:invisible">
          <Thread autoFocus={!upright} components={CHAT_PARTS} />
        </div>
      </SheetContent>
    </Sheet>
  );
}

function Call({ host, opening }: { host: Remote<Host>; opening: Opening }) {
  const { context, dispatch, actor, inCall, live, speaking, answering, waitingForTap, status, bars } = useCall(host);
  const chatAgent = /^agent:([^:]+):/.exec(opening.chatKey ?? "")?.[1];
  const { personas, agentIds, record, chosen, choose, idleVideoUrl, refetchFace, unusable, refetch } = usePersonas(host, chatAgent ?? "main");
  const [editing, setEditing] = useState<{ persona?: PersonaRecord }>();
  const [chatOpen, setChatOpen] = useState(false);
  const heldAs = useSyncExternalStore(onOrientation, orientation);

  // A mint during a call fills the cache: after the call ends, look once more.
  const wasInCall = useRef(false);
  useEffect(() => {
    if (inCall) wasInCall.current = true;
    else if (wasInCall.current) {
      wasInCall.current = false;
      void refetchFace();
    }
  }, [inCall, refetchFace]);

  // Also after an edit: the token held has the old face and voice.
  const [edits, setEdits] = useState(0);
  const callable = chosen && record?.enabled !== false ? chosen.id : undefined;
  useEffect(() => { if (callable) dispatch({ type: "choose", persona: { id: callable } }); }, [callable, edits, heldAs]);

  const [voice] = useState(() => new CallVoice(dispatch));
  voice.start = () => {
    // The persona's agent answers, so a chat of another agent cannot carry the call.
    const sessionKey = opening.chatKey && chatAgent === chosen!.agentId ? opening.chatKey : `agent:${chosen!.agentId}:main`;
    dispatch({ type: "start", persona: chosen!, sessionKey });
  };
  useEffect(() => voice.show({ inCall, live, speaking }), [inCall, live, speaking]);

  useEffect(() => {
    const { unsubscribe } = actor.on("transcript", (words) => voice.write(words));
    return unsubscribe;
  }, [actor, voice]);

  const runtime = useExternalStoreRuntime({
    messages: NO_MESSAGES,
    isDisabled: !inCall,
    adapters: { voice },
    onNew: async () => {},
  });

  const wanted = useRef(opening.startAtOnce);
  useEffect(() => {
    if (!wanted.current || unusable) return;
    wanted.current = false;
    runtime.thread.connectVoice();
  }, [unusable]);

  const refused = inCall && context.microphone.refused;
  const notice = refused
    ? `Your browser gives no microphone (${refused}). Allow it for this site, then call again. You can type until then.`
    : context.notice || (!inCall && unusable) || FACE_NOTES[context.faceState ?? ""];
  const upright = context.shape === "portrait";

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <div className={cn("flex min-h-0 flex-1 flex-col", chatOpen && inCall && !upright && "sm:pr-[28rem]")}>
        <div className="flex min-h-0 flex-1 justify-center p-2">
          <PictureBox shape={context.shape} inCall={inCall} live={live} idleVideoUrl={inCall ? context.idleVideoUrl : idleVideoUrl} onVideo={(video) => context.anam.showIn(video)}>
            {waitingForTap && (
              <Button size="lg" className="absolute top-1/2 left-1/2 h-14 -translate-1/2 rounded-full px-8 text-lg" onClick={() => dispatch({ type: "tap" })}>
                <Volume2Icon />Tap to start
              </Button>
            )}
          </PictureBox>
        </div>
        <footer className="flex shrink-0 flex-col items-center gap-3 px-3 pt-1 pb-4">
          <div className="flex h-8 items-center gap-3">
            {inCall && <BarVisualizer state={bars} mediaStream={context.muted ? undefined : context.microphone.stream} barCount={5} centerAlign data-testid="microphone" className="h-8 w-16 gap-1 bg-transparent p-0 *:bg-primary" />}
            <h1 className="font-semibold">{chosen?.label ?? "Video call"}</h1>
            <p role="status" data-testid="status" className="text-sm text-muted-foreground">{status}</p>
          </div>
          <p role="alert" className="max-w-xl text-center text-sm text-balance empty:hidden">{notice}</p>
          {inCall ? (
            <div className="flex items-center gap-4 [&_button]:size-12 [&_button]:rounded-full [&_button]:bg-secondary [&_svg]:size-5">
              <VoiceMuteButton />
              <TooltipIconButton tooltip="Chat" onClick={() => setChatOpen(true)}><MessageSquareTextIcon /></TooltipIconButton>
              {answering && <TooltipIconButton tooltip="Stop the answer" onClick={() => dispatch({ type: "cancel" })}><SquareIcon /></TooltipIconButton>}
              <VoiceDisconnectButton />
            </div>
          ) : (
            <>
              <Personas personas={personas} chosen={record}choose={choose} edit={(persona) => setEditing({ persona })} />
              {!unusable && <div className="[&_button]:h-12 [&_button]:rounded-full [&_button]:px-8 [&_button]:text-base"><VoiceConnectButton /></div>}
            </>
          )}
        </footer>
      </div>
      <ChatSheet open={chatOpen && inCall} onClose={() => setChatOpen(false)} upright={upright} name={chosen?.label ?? ""} status={status} />
      <PersonaSheet open={!!editing} onClose={() => setEditing(undefined)} host={host} agentIds={agentIds} persona={editing?.persona}
        onSaved={(saved) => { setEditing(undefined); choose(saved); setEdits((count) => count + 1); void refetch(); }} />
    </AssistantRuntimeProvider>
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
