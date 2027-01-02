import slugify from "@sindresorhus/slugify";
import { useMutation } from "@tanstack/react-query";
import type { Remote } from "comlink";
import { Controller, useForm } from "react-hook-form";
import { Button } from "@/components/ui/button";
import { Field, FieldContent, FieldDescription, FieldError, FieldGroup, FieldLabel, FieldLegend, FieldSet } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import type { Host } from "../host.js";
import type { PersonaRecord } from "../personas.js";
import { readPicture } from "./picture.js";
import { VoicePicker } from "./voice-picker.js";

// Anam's public styles for Cara 4: https://anam.ai/docs/personas/director-notes
const STYLES = ["neutral", "happy", "warm", "playful", "supportive", "sad", "angry", "distressed"];
const FACE_STATES: Record<string, string> = {
  ready: "The face is ready.",
  seeding: "The face is still being made.",
  failed: "The face could not be made. It is tried again later.",
  stock: "No picture yet: a stock face is shown.",
};

interface Values {
  label: string; agentId: string; voiceId: string; presetStyle: string; directorNotes: string; idleNotes: string;
  expressivity: string; enabled: boolean; locked: boolean; picture?: FileList;
}

const valuesOf = (persona: PersonaRecord | undefined, agentId = ""): Values => ({
  label: "", agentId, voiceId: "", presetStyle: "", directorNotes: "", idleNotes: "", enabled: true, locked: false,
  ...persona, expressivity: persona?.expressivity?.toString() ?? "",
});

async function save(host: Remote<Host>, persona: PersonaRecord | undefined, values: Values) {
  const { label, agentId, voiceId, presetStyle, directorNotes, idleNotes, expressivity, enabled, locked, picture } = values;
  return host.savePersona({
    id: persona?.id ?? (slugify(label) || crypto.randomUUID()),
    create: !persona,
    fields: {
      label, agentId, enabled, locked,
      voiceId: voiceId || null,
      presetStyle: presetStyle || null,
      // Anam refuses a preset style together with notes.
      directorNotes: presetStyle ? null : directorNotes || null,
      idleNotes: presetStyle ? null : idleNotes || null,
      expressivity: expressivity === "" ? null : Number(expressivity),
      ...(picture?.[0] ? await readPicture(picture[0]) : {}),
    },
  });
}

interface FormProps { host: Remote<Host>; agentIds: string[]; persona?: PersonaRecord; newFor?: string; onSaved(saved: PersonaRecord): void }

function PersonaForm({ host, agentIds, persona, newFor, onSaved }: FormProps) {
  const { register, control, watch, handleSubmit, formState: { errors } } = useForm<Values>({ defaultValues: valuesOf(persona, newFor ?? agentIds[0]) });
  const saving = useMutation({ mutationFn: (values: Values) => save(host, persona, values), onSuccess: onSaved });
  const missingAgent = persona && !agentIds.includes(persona.agentId) ? persona.agentId : undefined;
  return (
    <form onSubmit={handleSubmit((values) => saving.mutate(values))} className="flex min-h-0 flex-1 flex-col">
      <FieldGroup className="min-h-0 flex-1 overflow-y-auto px-4 pb-4">
        <FieldSet>
          <Field data-invalid={!!errors.label}>
            <FieldLabel htmlFor="label">Name</FieldLabel>
            <Input id="label" aria-invalid={!!errors.label} {...register("label", { required: "A persona needs a name.", setValueAs: (text: string) => text.trim() })} />
            <FieldError errors={[errors.label]} />
          </Field>
          <Field>
            <FieldLabel htmlFor="agentId">Agent that answers</FieldLabel>
            <NativeSelect id="agentId" className="w-full" {...register("agentId")}>
              {agentIds.map((id) => <NativeSelectOption key={id} value={id}>{id}</NativeSelectOption>)}
              {missingAgent && <NativeSelectOption value={missingAgent}>{missingAgent} (does not exist in OpenClaw)</NativeSelectOption>}
            </NativeSelect>
          </Field>
          <Field>
            <FieldLabel htmlFor="picture">Picture</FieldLabel>
            <Input id="picture" type="file" accept="image/*" {...register("picture")} />
            <FieldDescription>Square, at least 1152 × 1152. {FACE_STATES[persona?.faceState ?? "stock"]}</FieldDescription>
          </Field>
        </FieldSet>
        <FieldSet>
          <FieldLegend>Voice and manner</FieldLegend>
          <Field>
            <FieldLabel htmlFor="voiceId">Voice</FieldLabel>
            <Controller name="voiceId" control={control} render={({ field }) => <VoicePicker id="voiceId" host={host} value={field.value} onChange={field.onChange} />} />
          </Field>
          <Field>
            <FieldLabel htmlFor="presetStyle">Style</FieldLabel>
            <NativeSelect id="presetStyle" className="w-full" {...register("presetStyle")}>
              <NativeSelectOption value="">My own notes</NativeSelectOption>
              {STYLES.map((name) => <NativeSelectOption key={name} value={name}>{name}</NativeSelectOption>)}
            </NativeSelect>
          </Field>
          {!watch("presetStyle") && (
            <>
              <Field>
                <FieldLabel htmlFor="directorNotes">How they speak</FieldLabel>
                <Textarea id="directorNotes" placeholder="Warm, composed, looks at the camera" {...register("directorNotes")} />
              </Field>
              <Field>
                <FieldLabel htmlFor="idleNotes">How they listen</FieldLabel>
                <Textarea id="idleNotes" placeholder="Attentive, nods slowly" {...register("idleNotes")} />
              </Field>
            </>
          )}
          <Field>
            <FieldLabel htmlFor="expressivity">Strength of the style</FieldLabel>
            <Input id="expressivity" type="number" min="0" max="1" step="0.1" placeholder="Automatic" {...register("expressivity")} />
            <FieldDescription>From 0 to 1. Leave it empty for automatic.</FieldDescription>
          </Field>
        </FieldSet>
        <FieldSet>
          <FieldLegend>Access</FieldLegend>
          {([["enabled", "Can be called", "Off hides nothing, but no call can start."], ["locked", "Locked", "The agent may not change this persona."]] as const).map(([name, title, hint]) => (
            <Field key={name} orientation="horizontal">
              <FieldContent>
                <FieldLabel htmlFor={name}>{title}</FieldLabel>
                <FieldDescription>{hint}</FieldDescription>
              </FieldContent>
              <Controller name={name} control={control} render={({ field }) => <Switch id={name} checked={field.value} onCheckedChange={field.onChange} />} />
            </Field>
          ))}
        </FieldSet>
      </FieldGroup>
      <SheetFooter className="border-t">
        {saving.error && <FieldError>{saving.error.message}</FieldError>}
        <Button type="submit" size="lg" disabled={saving.isPending}>{saving.isPending ? "Saving…" : "Save"}</Button>
      </SheetFooter>
    </form>
  );
}

export function PersonaSheet({ open, onClose, ...form }: FormProps & { open: boolean; onClose(): void }) {
  return (
    <Sheet open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <SheetContent className="w-full sm:max-w-md">
        <SheetHeader>
          <SheetTitle>{form.persona ? `Edit ${form.persona.label}` : "New persona"}</SheetTitle>
          <SheetDescription>Who answers a video call, and how they look and sound.</SheetDescription>
        </SheetHeader>
        <PersonaForm {...form} />
      </SheetContent>
    </Sheet>
  );
}
