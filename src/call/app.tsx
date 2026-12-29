import { useEffect, useRef, useState, type RefObject } from "react";
import { useMachine } from "@xstate/react";
import { proxy, type Remote } from "comlink";
import { MediaController, MediaMuteButton } from "media-chrome/react";
import { MicIcon, MicOffIcon, PencilIcon, PhoneIcon, PhoneOffIcon, PlusIcon, Volume2Icon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { Host, Opening, Orientation } from "../host.js";
import type { PersonaRecord } from "../personas.js";
import { VERSION } from "../version.js";
import { callMachine, type CallEvent } from "./machine.js";
import { PersonaSheet } from "./persona-form.js";
import { Transcript } from "./transcript.js";

const LAST_PERSONA = "anam-avatar.persona";
const FACE_NOTES: Record<string, string> = {
  seeding: "Stock face: this persona's own face is still being made.",
  failed: "Stock face: this persona's own face could not be made.",
  stock: "Stock face: no face of its own has been made for this persona yet.",
};
const orientation = (): Orientation => (innerHeight > innerWidth ? "portrait" : "landscape");

function usePersonas(host: Remote<Host>, chatAgent: string) {
  const [personas, setPersonas] = useState<PersonaRecord[]>([]);
  const [agentIds, setAgentIds] = useState<string[]>([]);
  const [chosenId, setChosenId] = useState(() => localStorage.getItem(LAST_PERSONA) ?? "");
  const [problem, setProblem] = useState("The personas are still loading.");
  const load = async () => {
    try {
      const [found, agents] = await Promise.all([host.personas(), host.agentIds()]);
      setPersonas(found);
      setAgentIds(agents);
      setProblem("");
    } catch (error) {
      setProblem(`The personas could not be loaded: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  useEffect(() => { void load(); }, []);
  const enabled = personas.filter((persona) => persona.enabled);
  const chosen = personas.find(({ id }) => id === chosenId)
    ?? enabled.find(({ id }) => id === chatAgent) ?? enabled.find(({ agentId }) => agentId === chatAgent) ?? enabled[0];
  const choose = (id: string) => {
    localStorage.setItem(LAST_PERSONA, id);
    setChosenId(id);
  };
  const unusable = problem
    || (!chosen ? "There is no persona to call. Create one with +." : "")
    || (!chosen!.enabled ? `${chosen!.label} is switched off. Edit it to switch it on.` : "")
    || (!agentIds.includes(chosen!.agentId) ? `${chosen!.label} is answered by the agent "${chosen!.agentId}", and OpenClaw has no such agent.` : "");
  return { personas, agentIds, chosen, choose, unusable, load };
}

const LiveVideo = ({ ref, shown }: { ref: RefObject<HTMLVideoElement | null>; shown: boolean }) => (
  <MediaController gesturesDisabled noHotkeys noAutohide className="absolute inset-0 size-full bg-transparent">
    <video ref={ref} id="anam-live" slot="media" playsInline className="size-full object-contain" />
    {shown && <MediaMuteButton slot="top-chrome" className="m-3 ml-auto rounded-full bg-black/50 p-2" />}
  </MediaController>
);

function IdleLoop({ url, shown }: { url?: string; shown: boolean }) {
  const loop = useRef<HTMLVideoElement>(null);
  useEffect(() => { if (shown) void loop.current?.play().catch(() => {}); }, [shown, url]);
  return url && <video ref={loop} src={url} muted loop playsInline autoPlay data-testid="idle" hidden={!shown} className="absolute inset-0 size-full object-contain" />;
}

function Call({ host, opening, video }: { host: Remote<Host>; opening: Opening; video: RefObject<HTMLVideoElement | null> }) {
  const send = useRef<(event: CallEvent) => void>(() => {});
  const [state, dispatch] = useMachine(callMachine, {
    input: { host, orientation, video: video.current!, report: (event) => send.current(event) },
  });
  send.current = dispatch;
  const { context } = state;
  const chatAgent = /^agent:([^:]+):/.exec(opening.chatKey ?? "")?.[1];
  const { personas, agentIds, chosen, choose, unusable, load } = usePersonas(host, chatAgent ?? "main");
  const [editing, setEditing] = useState<{ persona?: PersonaRecord }>();

  useEffect(() => { void host.onAgentEvent(proxy((event) => send.current({ type: "agent", event }))); }, [host]);

  // Also after an edit, which gives a new record: the token held has the old face and voice.
  useEffect(() => { if (chosen?.enabled) dispatch({ type: "choose", persona: chosen }); }, [chosen]);

  const inCall = state.matches("call");
  const live = state.matches({ call: { session: "live" } });
  const start = () => {
    if (!chosen || unusable) return;
    // The persona's agent answers, so a chat of another agent cannot carry the call.
    const sessionKey = opening.chatKey && chatAgent === chosen.agentId ? opening.chatKey : `agent:${chosen.agentId}:main`;
    dispatch({ type: "start", persona: chosen, sessionKey });
  };
  const wanted = useRef(opening.startAtOnce);
  useEffect(() => {
    if (!wanted.current || unusable) return;
    wanted.current = false;
    start();
  }, [unusable]);

  const status = !inCall ? "Not in a call"
    : state.matches({ call: { session: "waitingForTap" } }) ? "Tap to start"
    : !live ? (context.sessionIds.length > 0 ? "One moment…" : "Connecting…")
    : context.approval ? "Waiting for your approval in the chat"
    : state.matches({ call: { turn: "thinking" } }) ? (context.tool ? `Working: ${context.tool}` : "Thinking…")
    : state.matches({ call: { turn: "speaking" } }) ? "Speaking"
    : state.matches({ call: { turn: "hearing" } }) ? "Hearing you" : "Listening";
  const answering = state.matches({ call: { turn: "thinking" } }) || state.matches({ call: { turn: "speaking" } });

  return (
    <>
      <IdleLoop url={context.idleVideoUrl} shown={!live} />
      <header className="absolute inset-x-0 top-0 flex items-center gap-3 p-4">
        <h1 className="text-lg font-semibold">{chosen?.label ?? "Video call"}</h1>
        <Badge variant={live ? "default" : "secondary"} role="status" data-testid="status">{status}</Badge>
      </header>
      {state.matches({ call: { session: "waitingForTap" } }) && (
        <Button size="lg" className="absolute top-1/2 left-1/2 h-14 -translate-1/2 rounded-full px-8 text-lg" onClick={() => dispatch({ type: "tap" })}>
          <Volume2Icon />Tap to start
        </Button>
      )}
      <footer className="absolute inset-x-0 bottom-0 flex flex-col items-center gap-4 bg-linear-to-t from-black/80 to-transparent p-4">
        <p role="alert" className="max-w-xl text-center text-sm empty:hidden">{context.notice || (!inCall && unusable) || FACE_NOTES[context.faceState ?? ""]}</p>
        <Transcript lines={context.lines} inCall={inCall} answering={answering} onType={(text) => dispatch({ type: "type", text })} onCancel={() => dispatch({ type: "cancel" })} />
        {!inCall && (
          <nav aria-label="Personas" className="flex flex-wrap justify-center gap-2">
            {personas.map((persona) => (
              <Button key={persona.id} size="sm" variant={persona.id === chosen?.id ? "default" : "secondary"} aria-pressed={persona.id === chosen?.id} className={persona.enabled ? "" : "opacity-50"} onClick={() => choose(persona.id)}>{persona.label}</Button>
            ))}
            {chosen && <Button size="icon-sm" variant="outline" aria-label="Edit this persona" onClick={() => setEditing({ persona: chosen })}><PencilIcon /></Button>}
            <Button size="icon-sm" variant="outline" aria-label="New persona" onClick={() => setEditing({})}><PlusIcon /></Button>
          </nav>
        )}
        <div className="flex items-center gap-4">
          {inCall && (
            <Button size="icon-lg" variant="secondary" className="rounded-full" aria-label={context.muted ? "Unmute microphone" : "Mute microphone"} onClick={() => dispatch({ type: "mute" })}>
              {context.muted ? <MicOffIcon /> : <MicIcon />}
            </Button>
          )}
          {inCall
            ? <Button size="icon" variant="destructive" className="size-16 rounded-full" aria-label="End call" onClick={() => dispatch({ type: "end", reason: "ended by the caller" })}><PhoneOffIcon className="size-7" /></Button>
            : <Button size="icon" className="size-16 rounded-full bg-green-600 text-white hover:bg-green-500" aria-label="Start call" disabled={!!unusable} onClick={start}><PhoneIcon className="size-7" /></Button>}
        </div>
      </footer>
      <PersonaSheet open={!!editing} onClose={() => setEditing(undefined)} host={host} agentIds={agentIds} persona={editing?.persona}
        onSaved={(saved) => { setEditing(undefined); choose(saved.id); void load(); }} />
    </>
  );
}

export function App({ host }: { host: Remote<Host> }) {
  const video = useRef<HTMLVideoElement>(null);
  const [opening, setOpening] = useState<Opening>();
  useEffect(() => { void host.open().then(setOpening); }, [host]);
  return (
    <main className="fixed inset-0 overflow-hidden">
      <LiveVideo ref={video} shown={!!opening} />
      {opening && opening.version !== VERSION && <p role="alert" className="absolute inset-x-0 top-1/2 text-center">The plugin was updated. Close OpenClaw and open it again.</p>}
      {opening?.version === VERSION && <Call host={host} opening={opening} video={video} />}
    </main>
  );
}
