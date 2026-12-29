import { useActionState, useEffect, useState, type ReactNode } from "react";
import type { Remote } from "comlink";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import type { Host, Voice } from "../host.js";
import type { PersonaRecord } from "../personas.js";
import { readPicture } from "./picture.js";

// Anam's public styles for Cara 4: https://anam.ai/docs/personas/director-notes
const STYLES = ["neutral", "happy", "warm", "playful", "supportive", "sad", "angry", "distressed"];
const FACE_STATES: Record<string, string> = {
  ready: "The face is ready.",
  seeding: "The face is still being made.",
  failed: "The face could not be made. It is tried again later.",
  stock: "No picture yet: a stock face is shown.",
};
const SEARCH_PAUSE_MS = 300;

const personaIdFrom = (label: string) =>
  label.normalize("NFD").toLowerCase().replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
  || `persona-${Date.now().toString(36)}`;

const Field = ({ title, children }: { title: string; children: ReactNode }) => (
  <Label className="grid gap-2">{title}{children}</Label>
);

const CheckField = ({ name, title, checked }: { name: string; title: string; checked: boolean }) => (
  <Label className="flex items-center gap-2"><Checkbox name={name} defaultChecked={checked} />{title}</Label>
);

function VoiceField({ host, current }: { host: Remote<Host>; current?: string }) {
  const [search, setSearch] = useState("");
  const [voices, setVoices] = useState<Voice[]>([]);
  const [chosen, setChosen] = useState(current ?? "");
  const [note, setNote] = useState("");
  useEffect(() => {
    if (!search.trim()) return;
    let current = true;
    const timer = setTimeout(async () => {
      try {
        const found = await host.voices(search.trim());
        if (!current) return;
        setVoices(found);
        setNote(`${found.length} voices found.`);
      } catch (error) {
        if (current) setNote(String(error));
      }
    }, SEARCH_PAUSE_MS);
    return () => { current = false; clearTimeout(timer); };
  }, [host, search]);
  const sample = voices.find(({ id }) => id === chosen)?.sampleUrl;
  return (
    <>
      <Field title="Find a voice"><Input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="For example: warm, British, Finnish" /></Field>
      <Field title="Voice">
        <NativeSelect name="voiceId" value={chosen} onChange={(event) => setChosen(event.target.value)}>
          <NativeSelectOption value="">Default voice</NativeSelectOption>
          {current && <NativeSelectOption value={current}>Current voice ({current.slice(0, 8)})</NativeSelectOption>}
          {voices.filter(({ id }) => id !== current).map(({ id, name }) => <NativeSelectOption key={id} value={id}>{name}</NativeSelectOption>)}
          {chosen && chosen !== current && !voices.some(({ id }) => id === chosen) && <NativeSelectOption value={chosen}>Chosen voice</NativeSelectOption>}
        </NativeSelect>
      </Field>
      {sample?.startsWith("https://") && <a className="text-sm underline" href={sample} target="_blank" rel="noreferrer">Listen to this voice</a>}
      {note && <p className="text-sm text-muted-foreground">{note}</p>}
    </>
  );
}

function PersonaForm({ host, agentIds, persona, onSaved }: {
  host: Remote<Host>; agentIds: string[]; persona?: PersonaRecord; onSaved(saved: PersonaRecord): void;
}) {
  const [style, setStyle] = useState(persona?.presetStyle ?? "");
  const [problem, save, saving] = useActionState(async (_before: string, form: FormData) => {
    const text = (name: string) => String(form.get(name) ?? "").trim();
    const file = form.get("picture");
    try {
      onSaved(await host.savePersona({
        id: persona?.id ?? personaIdFrom(text("label")),
        create: !persona,
        fields: {
          label: text("label"),
          agentId: text("agentId"),
          voiceId: text("voiceId") || null,
          presetStyle: style || null,
          // Anam refuses a preset style together with notes.
          directorNotes: style ? null : text("directorNotes") || null,
          idleNotes: style ? null : text("idleNotes") || null,
          expressivity: text("expressivity") === "" ? null : Number(text("expressivity")),
          enabled: form.has("enabled"),
          locked: form.has("locked"),
          ...(file instanceof File && file.size ? await readPicture(file) : {}),
        },
      }));
      return "";
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }, "");
  const agents = persona && !agentIds.includes(persona.agentId) ? [...agentIds, persona.agentId] : agentIds;
  return (
    <form action={save} className="grid gap-5 px-4 pb-6">
      <Field title="Name"><Input name="label" defaultValue={persona?.label} required /></Field>
      <Field title="Picture (square, at least 1152 × 1152)"><Input name="picture" type="file" accept="image/*" /></Field>
      <p className="text-sm text-muted-foreground">{FACE_STATES[persona?.faceState ?? "stock"]}</p>
      <VoiceField host={host} current={persona?.voiceId} />
      <Field title="Style">
        <NativeSelect value={style} onChange={(event) => setStyle(event.target.value)}>
          <NativeSelectOption value="">My own notes</NativeSelectOption>
          {STYLES.map((name) => <NativeSelectOption key={name} value={name}>{name}</NativeSelectOption>)}
        </NativeSelect>
      </Field>
      <Field title="How they speak"><Textarea name="directorNotes" defaultValue={persona?.directorNotes} disabled={style !== ""} placeholder="Warm, composed, looks at the camera" /></Field>
      <Field title="How they listen"><Textarea name="idleNotes" defaultValue={persona?.idleNotes} disabled={style !== ""} placeholder="Attentive, nods slowly" /></Field>
      <Field title="Strength of the style, 0 to 1 (empty: automatic)"><Input name="expressivity" type="number" min="0" max="1" step="0.1" defaultValue={persona?.expressivity} /></Field>
      <Field title="Agent that answers">
        <NativeSelect name="agentId" defaultValue={persona?.agentId}>
          {agents.map((id) => <NativeSelectOption key={id} value={id}>{agentIds.includes(id) ? id : `${id} (does not exist in OpenClaw)`}</NativeSelectOption>)}
        </NativeSelect>
      </Field>
      <CheckField name="enabled" title="Can be called" checked={persona?.enabled ?? true} />
      <CheckField name="locked" title="Locked: the agent may not change it" checked={persona?.locked ?? false} />
      {problem && <p role="alert" className="text-sm text-destructive">{problem}</p>}
      <Button type="submit" disabled={saving}>{saving ? "Saving…" : "Save"}</Button>
    </form>
  );
}

export function PersonaSheet({ open, onClose, ...form }: Parameters<typeof PersonaForm>[0] & { open: boolean; onClose(): void }) {
  return (
    <Sheet open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-lg">
        <SheetHeader>
          <SheetTitle>{form.persona ? `Edit ${form.persona.label}` : "New persona"}</SheetTitle>
          <SheetDescription>Who answers a video call, and how they look and sound.</SheetDescription>
        </SheetHeader>
        <PersonaForm {...form} />
      </SheetContent>
    </Sheet>
  );
}
