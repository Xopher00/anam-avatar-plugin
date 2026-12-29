// Persona records live in the supply's database; this translates them.
import type { Static } from "typebox";
import type { PersonaRecord as PersonaSchema } from "./contract.js";

export type PersonaRecord = Static<typeof PersonaSchema>;

/** `null` clears a value, a missing one stays as it is. */
export interface PersonaFields {
  label: string;
  agentId: string;
  voiceId: string | null;
  presetStyle: string | null;
  directorNotes: string | null;
  idleNotes: string | null;
  expressivity: number | null;
  enabled: boolean;
  locked: boolean;
  faceImageBase64?: string;
  faceImageType?: string;
}

export const SAVE_PERSONA = "anam-avatar.savePersona";
export interface SavePersona { id: string; create: boolean; fields: PersonaFields }

/** A record as the supply sends it. */
export interface SupplyPersona {
  id: string;
  label: string;
  agent_id: string;
  voice_id: string | null;
  preset_style: string | null;
  director_notes: string | null;
  idle_notes: string | null;
  expressivity: number | null;
  enabled: boolean;
  locked: boolean;
  face_state?: string;
}

export function fromSupply(row: SupplyPersona): PersonaRecord {
  return {
    id: row.id,
    label: row.label,
    agentId: row.agent_id,
    enabled: row.enabled,
    locked: row.locked,
    ...(row.voice_id ? { voiceId: row.voice_id } : {}),
    ...(row.preset_style ? { presetStyle: row.preset_style } : {}),
    ...(row.director_notes ? { directorNotes: row.director_notes } : {}),
    ...(row.idle_notes ? { idleNotes: row.idle_notes } : {}),
    ...(typeof row.expressivity === "number" ? { expressivity: row.expressivity } : {}),
    ...(row.face_state ? { faceState: row.face_state } : {}),
  };
}

export function toSupply(fields: PersonaFields) {
  return {
    label: fields.label,
    agent_id: fields.agentId,
    voice_id: fields.voiceId,
    preset_style: fields.presetStyle,
    director_notes: fields.directorNotes,
    idle_notes: fields.idleNotes,
    expressivity: fields.expressivity,
    enabled: fields.enabled,
    locked: fields.locked,
    // Left out, not null: the supply makes the face again when it gets a picture.
    ...(fields.faceImageBase64 ? { face_image_base64: fields.faceImageBase64, face_image_type: fields.faceImageType } : {}),
  };
}
