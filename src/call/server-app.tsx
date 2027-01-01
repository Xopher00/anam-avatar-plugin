// Server-side brain: Anam runs the conversation. This page is a
// front end only — persona picker, video, microphone, transcript,
// typed input, and rejoining when a session hits its cap.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { AnamEvent, createClient, type AnamClient, type Message } from "@anam-ai/js-sdk";
import type { Remote } from "comlink";
import { cn } from "cn";
import { Button } from "@/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import type { Host, Opening } from "../host.js";
import type { PersonaRecord } from "../personas.js";
import { VERSION } from "../version.js";
import { PersonaSheet } from "./persona-form.js";
import { PictureBox, onOrientation, orientation } from "./picture-box.js";

const LAST_PERSONA = "anam-avatar.persona";

function lastPersonaId(): string | undefined {
  try { return JSON.parse(localStorage.getItem(LAST_PERSONA) ?? "")?.id; } catch { return undefined; }
}

function Call({ host, opening }: { host: Remote<Host>; opening: Opening }) {
  const list = useQuery({ queryKey: ["personas"], queryFn: () => host.personas(), staleTime: Infinity });
  const agents = useQuery({ queryKey: ["agents"], queryFn: () => host.agentIds(), staleTime: Infinity });
  const personas = list.data ?? [];
  const [chosenId, setChosenId] = useState<string | undefined>(lastPersonaId);
  const chosen = personas.find((p) => p.id === chosenId && p.enabled)
    ?? personas.find((p) => p.enabled);
  const [editing, setEditing] = useState<{ persona?: PersonaRecord }>();
  const [status, setStatus] = useState("Not in a call");
  const [inCall, setInCall] = useState(false);
  const [live, setLive] = useState(false);
  const [muted, setMuted] = useState(false);
  const [messages, setMessages] = useState<Message[]>([]);
  const [typed, setTyped] = useState("");
  const [idleVideoUrl, setIdleVideoUrl] = useState<string>();
  const client = useRef<AnamClient | undefined>(undefined);
  const sessionId = useRef<string | undefined>(undefined);
  const stopping = useRef(false);
  const joining = useRef(false);
  const generation = useRef(0);
  const startedOnce = useRef(false);
  const rejoinTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const shape = useSyncExternalStore(onOrientation, orientation);

  const choose = (persona: PersonaRecord) => {
    localStorage.setItem(LAST_PERSONA, JSON.stringify({ id: persona.id, label: persona.label, agentId: persona.agentId }));
    setChosenId(persona.id);
  };

  async function join(persona: PersonaRecord, rejoins = 0): Promise<void> {
    if (joining.current || stopping.current) return;
    joining.current = true;
    const mine = ++generation.current;
    const current = () => generation.current === mine && !stopping.current;
    try {
      const { sessionToken, idleVideoUrl: idle } = await host.startSession({ persona: persona.id, orientation: shape });
      if (!current()) return;
      if (idle) setIdleVideoUrl(idle);
      const next = createClient(sessionToken);
      client.current = next;
      let wasLive = false;
      next.addListener(AnamEvent.SESSION_READY, (id: string) => {
        if (!current()) return;
        sessionId.current = id;
        host.sessionOpened(id);
        wasLive = true;
        setLive(true);
        setStatus("Listening");
        void host.log(`live ${persona.id} ${id}`);
      });
      next.addListener(AnamEvent.MESSAGE_HISTORY_UPDATED, (history: Message[]) => { if (current()) setMessages(history); });
      next.addListener(AnamEvent.USER_SPEECH_STARTED, () => { if (current()) setStatus("Hearing you"); });
      next.addListener(AnamEvent.USER_SPEECH_ENDED, () => { if (current()) setStatus("Thinking…"); });
      next.addListener(AnamEvent.SERVER_WARNING, (text: string) => {
        if (!current()) return;
        setStatus(text);
        void host.log(`server warning: ${text}`);
      });
      next.addListener(AnamEvent.CONNECTION_CLOSED, (reason: string, details?: string) => {
        if (!current()) return;
        void host.log(`closed ${persona.id}: ${reason}${details ? ` ${details}` : ""}`);
        setLive(false);
        const ended = sessionId.current;
        sessionId.current = undefined;
        if (ended) void host.endSession(ended).catch(() => {});
        // Rejoin only a session that actually went live (the cap),
        // a few times at most, never in a tight loop.
        if (wasLive && rejoins < 10 && reason === "CONNECTION_CLOSED_CODE_SERVER_CLOSED_CONNECTION") {
          setStatus("One moment…");
          rejoinTimer.current = setTimeout(() => { joining.current = false; void join(persona, rejoins + 1); }, 2000);
        } else {
          joining.current = false;
          setInCall(false);
          setStatus(wasLive ? "Call ended" : `Could not connect: ${reason}`);
        }
      });
      void host.log(`joining ${persona.id}`);
      await Promise.race([
        next.streamToVideoElement("anam-live"),
        new Promise((_, reject) => setTimeout(() => reject(new Error("connect timed out")), 20000)),
      ]);
    } catch (error) {
      joining.current = false;
      if (!current()) return;
      setStatus(String(error));
      void host.log(`call failed: ${String(error)}`);
      setInCall(false);
    }
  }

  async function start() {
    if (!chosen) return;
    stopping.current = false;
    setInCall(true);
    setMessages([]);
    setStatus("Connecting…");
    await join(chosen);
  }

  async function stop() {
    stopping.current = true;
    generation.current++;
    joining.current = false;
    clearTimeout(rejoinTimer.current);
    setInCall(false);
    setLive(false);
    setStatus("Not in a call");
    await client.current?.stopStreaming().catch(() => {});
    if (sessionId.current) await host.endSession(sessionId.current).catch(() => {});
    sessionId.current = undefined;
    client.current = undefined;
  }

  useEffect(() => () => { void stop(); }, []);
  useEffect(() => {
    if (opening.startAtOnce && chosen && !startedOnce.current) { startedOnce.current = true; void start(); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opening.startAtOnce, chosen?.id]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-0 flex-1 justify-center p-2">
        <PictureBox shape={shape} inCall={inCall} live={live} idleVideoUrl={idleVideoUrl} onVideo={() => {}} />
      </div>
      {inCall && messages.length > 0 && (
        <div className="max-h-40 overflow-y-auto px-4 text-sm">
          {messages.map((message, index) => (
            <p key={index} className={cn("py-1", message.role === "user" ? "text-right" : "")}>{message.content}</p>
          ))}
        </div>
      )}
      <footer className="flex shrink-0 flex-col items-center gap-3 px-3 pt-1 pb-4">
        <div className="flex h-8 items-center gap-3">
          <h1 className="font-semibold">{chosen?.label ?? "Video call"}</h1>
          <p role="status" className="text-sm text-muted-foreground">{status}</p>
        </div>
        {inCall ? (
          <div className="flex items-center gap-3">
            <Button variant="secondary" className="rounded-full" onClick={() => {
              const next = !muted;
              setMuted(next);
              if (next) client.current?.muteInputAudio(); else client.current?.unmuteInputAudio();
            }}>{muted ? "Unmute" : "Mute"}</Button>
            <form onSubmit={(event) => {
              event.preventDefault();
              if (typed.trim()) void client.current?.sendUserMessage(typed.trim());
              setTyped("");
            }}>
              <input value={typed} onChange={(event) => setTyped(event.target.value)} placeholder="Type instead"
                className="h-10 rounded-full border bg-transparent px-4" />
            </form>
            <Button variant="destructive" className="rounded-full" onClick={() => void stop()}>End call</Button>
          </div>
        ) : (
          <>
            <nav aria-label="Personas" className="flex max-w-full items-center gap-2">
              <ToggleGroup type="single" variant="outline" size="lg" spacing={2} value={chosen?.id ?? ""}
                onValueChange={(id) => { const persona = personas.find((p) => p.id === id); if (persona) choose(persona); }}
                className="min-w-0 overflow-x-auto">
                {personas.map(({ id, label, enabled }) => (
                  <ToggleGroupItem key={id} value={id} className={cn(!enabled && "opacity-50")}>{label}</ToggleGroupItem>
                ))}
              </ToggleGroup>
              {chosen && <Button size="icon-lg" variant="ghost" aria-label="Edit this persona" onClick={() => setEditing({ persona: chosen })}>✎</Button>}
              <Button size="icon-lg" variant="ghost" aria-label="New persona" onClick={() => setEditing({})}>+</Button>
            </nav>
            {chosen && <Button size="lg" className="rounded-full px-8" onClick={() => void start()}>Call {chosen.label}</Button>}
          </>
        )}
      </footer>
      <PersonaSheet open={!!editing} onClose={() => setEditing(undefined)} host={host} agentIds={agents.data ?? []}
        persona={editing?.persona}
        onSaved={(saved) => { setEditing(undefined); choose(saved); void list.refetch(); }} />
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
