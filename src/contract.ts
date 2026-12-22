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
      input: Type.Object(
        { persona: Type.Optional(Type.String({ maxLength: 128 })) },
        { additionalProperties: false },
      ),
      output: Type.Object({ sessionToken: Type.String() }),
    },
    reply: {
      kind: "action",
      description: "Run one user turn in the given session (default: the agent's main session); return reply text for Anam to speak.",
      input: Type.Object(
        {
          text: Type.String({ minLength: 1, maxLength: 8000 }),
          persona: Type.Optional(Type.String({ maxLength: 128 })),
          sessionKey: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
          turnId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
        },
        { additionalProperties: false },
      ),
      output: Type.Object({ text: Type.String() }),
    },
    interrupt: {
      kind: "action",
      description: "Cancel the in-flight voice reply turn (owner spoke over the agent).",
      input: Type.Object(
        {
          persona: Type.Optional(Type.String({ maxLength: 128 })),
          sessionKey: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
          turnId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
        },
        { additionalProperties: false },
      ),
      output: Type.Object({ aborted: Type.Boolean() }),
    },
    handover: {
      kind: "action",
      description: "Write the video-call record into the session: a start marker when the call connects, and duration, end reason and transcript when it ends, for any reason.",
      input: Type.Object(
        {
          kind: Type.Union([Type.Literal("start"), Type.Literal("end")]),
          persona: Type.Optional(Type.String({ maxLength: 128 })),
          sessionKey: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
          durationSec: Type.Optional(Type.Number({ minimum: 0 })),
          reason: Type.Optional(Type.String({ maxLength: 300 })),
          transcript: Type.Optional(Type.String({ maxLength: 12000 })),
          anamSessionIds: Type.Optional(Type.Array(Type.String({ maxLength: 128 }), { maxItems: 32 })),
        },
        { additionalProperties: false },
      ),
      output: Type.Object({ recorded: Type.Boolean() }),
    },
    personas: {
      kind: "query",
      description: "Configured personas: display label and supply persona id.",
      input: Type.Object({}, { additionalProperties: false }),
      output: Type.Object({
        personas: Type.Array(
          Type.Object({ id: Type.String(), label: Type.String() }),
        ),
      }),
    },
  },
  events: {
    // Visible reply text as it is produced (commentary before tool
    // calls), so speech starts before the whole turn finishes.
    reply_chunk: Type.Object({
      turnId: Type.String(),
      text: Type.String(),
    }),
  },
});
