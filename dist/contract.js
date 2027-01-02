import { Type } from "typebox";
import { defineFeatureContract } from "openclaw/plugin-sdk/feature-contract";
export const PersonaRecord = Type.Object({
    id: Type.String(),
    label: Type.String(),
    agentId: Type.String(),
    voiceId: Type.Optional(Type.String()),
    presetStyle: Type.Optional(Type.String()),
    directorNotes: Type.Optional(Type.String()),
    idleNotes: Type.Optional(Type.String()),
    expressivity: Type.Optional(Type.Number()),
    enabled: Type.Boolean(),
    locked: Type.Boolean(),
    faceState: Type.Optional(Type.String()),
});
/** An agent puts it on a chat's dashboard as `anam-avatar:call`. */
export const CALL_WIDGET = "call";
// Words and answers are not here: the call page uses OpenClaw's own chat
// for them, so text, voice and face are one conversation.
export const contract = defineFeatureContract({
    pluginId: "anam-avatar",
    operations: {
        start_session: {
            kind: "action",
            description: "Mint an Anam session token from the supply side.",
            input: Type.Object({
                persona: Type.String({ minLength: 1, maxLength: 128 }),
                orientation: Type.Union([Type.Literal("portrait"), Type.Literal("landscape")]),
                /** The chat's key when the call was opened from one, so turns answer there. */
                sessionKey: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
            }, { additionalProperties: false }),
            output: Type.Object({
                sessionToken: Type.String(),
                idleVideoUrl: Type.Optional(Type.String()),
                faceState: Type.Optional(Type.String()),
            }),
        },
        end_session: {
            kind: "action",
            description: "End an Anam session at the supply side, so it no longer counts against the limit.",
            input: Type.Object({ sessionId: Type.String({ minLength: 1, maxLength: 128 }) }, { additionalProperties: false }),
            output: Type.Object({ ended: Type.Boolean() }),
        },
        kill_sessions: {
            kind: "action",
            description: "Stop every live Anam session on every pool account.",
            input: Type.Object({}, { additionalProperties: false }),
            output: Type.Object({ killed: Type.Number(), still_live: Type.Number() }),
        },
        handover: {
            kind: "action",
            description: "Write the video-call record into the session: a start marker when the call connects, and duration and reason when it ends.",
            input: Type.Object({
                kind: Type.Union([Type.Literal("start"), Type.Literal("end")]),
                label: Type.String({ maxLength: 128 }),
                sessionKey: Type.String({ minLength: 1, maxLength: 512 }),
                durationSec: Type.Optional(Type.Number({ minimum: 0 })),
                reason: Type.Optional(Type.String({ maxLength: 300 })),
                anamSessionIds: Type.Optional(Type.Array(Type.String({ maxLength: 128 }), { maxItems: 32 })),
            }, { additionalProperties: false }),
            output: Type.Object({ recorded: Type.Boolean() }),
        },
        log: {
            kind: "action",
            description: "Record one of the call screen's log lines at the supply side, so it can be read after the call.",
            input: Type.Object({ text: Type.String({ minLength: 1, maxLength: 1000 }) }, { additionalProperties: false }),
            output: Type.Object({ recorded: Type.Boolean() }),
        },
        personas: {
            kind: "query",
            description: "The persona records in the supply's database.",
            input: Type.Object({}, { additionalProperties: false }),
            output: Type.Object({ personas: Type.Array(PersonaRecord) }),
        },
        voices: {
            kind: "query",
            description: "Search Anam's voices through the supply.",
            input: Type.Object({ search: Type.String({ maxLength: 200 }) }, { additionalProperties: false }),
            output: Type.Object({
                voices: Type.Array(Type.Object({ id: Type.String(), name: Type.String(), sampleUrl: Type.Optional(Type.String()) })),
            }),
        },
    },
    events: {},
});
