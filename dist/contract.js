import { Type } from "typebox";
import { defineFeatureContract } from "openclaw/plugin-sdk/feature-contract";
// Client-side custom LLM: Anam is face, ears and voice; completed
// user turns run in the chat the call was opened from (else the
// agent's main session), so text, TTS and face are one conversation.
// Supply mints tokens from the pooled accounts, so account switching
// mid-call needs no per-account registration.
export const contract = defineFeatureContract({
    pluginId: "anam-avatar",
    operations: {
        start_session: {
            kind: "action",
            description: "Mint an Anam session token from the supply side.",
            input: Type.Object({ persona: Type.Optional(Type.String({ maxLength: 128 })) }, { additionalProperties: false }),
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
        reply: {
            kind: "action",
            description: "Run one user turn in the given session (default: the agent's main session); return the reply text and how many reply_chunk events carried it.",
            input: Type.Object({
                text: Type.String({ minLength: 1, maxLength: 8000 }),
                persona: Type.Optional(Type.String({ maxLength: 128 })),
                sessionKey: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
                turnId: Type.String({ minLength: 1, maxLength: 128 }),
            }, { additionalProperties: false }),
            output: Type.Object({
                text: Type.String(),
                pieces: Type.Integer({ minimum: 0 }),
                part: Type.Integer({ minimum: 0 }),
            }),
        },
        steer: {
            kind: "action",
            description: "Give new words to a running voice turn without stopping its tools; `part` is the first part of the answer that knows them.",
            input: Type.Object({
                turnId: Type.String({ minLength: 1, maxLength: 128 }),
                text: Type.String({ minLength: 1, maxLength: 8000 }),
            }, { additionalProperties: false }),
            output: Type.Object({ accepted: Type.Boolean(), part: Type.Integer({ minimum: 0 }) }),
        },
        interrupt: {
            kind: "action",
            description: "Cancel a running voice turn and its tools.",
            input: Type.Object({ turnId: Type.String({ minLength: 1, maxLength: 128 }) }, { additionalProperties: false }),
            output: Type.Object({ aborted: Type.Boolean() }),
        },
        handover: {
            kind: "action",
            description: "Write the video-call record into the session: a start marker when the call connects, and duration and reason when it ends.",
            input: Type.Object({
                kind: Type.Union([Type.Literal("start"), Type.Literal("end")]),
                persona: Type.Optional(Type.String({ maxLength: 128 })),
                sessionKey: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
                durationSec: Type.Optional(Type.Number({ minimum: 0 })),
                reason: Type.Optional(Type.String({ maxLength: 300 })),
                anamSessionIds: Type.Optional(Type.Array(Type.String({ maxLength: 128 }), { maxItems: 32 })),
                replyMs: Type.Optional(Type.Array(Type.Number({ minimum: 0 }), { maxItems: 64 })),
            }, { additionalProperties: false }),
            output: Type.Object({ recorded: Type.Boolean() }),
        },
        personas: {
            kind: "query",
            description: "Configured personas: display label and supply persona id.",
            input: Type.Object({}, { additionalProperties: false }),
            output: Type.Object({
                personas: Type.Array(Type.Object({ id: Type.String(), label: Type.String() })),
            }),
        },
    },
    events: {
        reply_chunk: Type.Object({
            turnId: Type.String(),
            text: Type.String(),
            part: Type.Integer({ minimum: 0 }),
        }),
    },
});
