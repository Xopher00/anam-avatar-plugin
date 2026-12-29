// Persona records live in the supply's database; this translates them.
export const SAVE_PERSONA = "anam-avatar.savePersona";
export function fromSupply(row) {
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
export function toSupply(fields) {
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
