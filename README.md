# Anam Avatar

An OpenClaw plugin that gives your agent an Anam face and voice. You
talk to it in a video call; your agent answers.

Anam hears you, speaks, and shows the face. Your OpenClaw agent does the
thinking. Each thing you say runs in the chat you opened the call from.
From the sidebar page it runs in the agent's main session
(`agent:<agentId>:main`).

**Video call** in a chat's header opens the call page and starts the
call. The sidebar page and the side panel wait for the green button.

## How a call behaves

**Replies.** The agent's text goes to Anam as it is written, so speech
starts before the reply is complete. `[[directive]]` tags and voice ids
are removed first. After 10 seconds without new text, for example during
a slow tool, the speech stream is closed and the next text opens a new
one. Anam closes a silent stream itself after 15 seconds.

**Interrupting.** Anam stops speaking when it hears you. The agent does
not stop: it gets your words at its next step, as OpenClaw does for a
chat message, and its tools go on. You hear the answer that knows your
new words; the rest of the old answer is only in the chat. If the agent
cannot take the words, they become the next turn. To cancel the work,
say only "stop", "cancel" or "never mind". A cough does nothing.

**Longer than 3 minutes.** Anam's free plan ends a session after 3
minutes and allows one session at a time. From 2:30 the plugin changes
to a new session at the first pause, and at 2:52 without one. There is a
short gap in which you are not heard: the status shows "One moment…" and
the avatar's idle video plays. A reply that has not begun waits for the
new session. Two failed connections in a row end the call.
The old session is ended at Anam before the next one starts. If Anam
still refuses a start because of the one-session limit, the plugin tries
again after 3, 6 and 10 seconds.

**Ending.** Five minutes without speech end the call. The agent finishes
work it has already accepted, and the answer appears in the chat.

**Record.** The chat gets "Video call with … started" when the call
connects. When it ends, the chat gets the duration, the reason and the
Anam session ids. These are notices: the agent does not read them in
the chat, but gets the same text as context for a later turn. What was
said is already in the chat, turn by turn.

## Settings

In `openclaw.json`, under `plugins.entries.anam-avatar.config`:

| Setting | Meaning |
|---|---|
| `supplyUrl` | Address that returns a session token |
| `personas` | List of `id`, `label` and `agentId`. `id` names the face and voice at the supply; `agentId` is the agent that answers |

The supply receives `POST {"persona": "<persona id>"}` and returns
`{"sessionToken": "…", "idleVideoUrl": "https://…", "faceState": "ready"}`.
The video is optional. Without one, the last live picture is shown during
a change of session. When `faceState` is `seeding`, `failed` or `stock`,
the call shows a stock face and the call screen says why. A persona that
the supply does not know is a 404, and the call screen shows the
`error.message` of the answer. To end a session, the supply receives
`POST {"sessionId": "<id>"}` at the same address plus `/end`, and
returns `{"ended": true}`. If `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` are set,
they are sent as Cloudflare Access headers.

## Known limits

- A change of session at 2:52 can cut a sentence. The full text is in
  the chat.
- Words that Anam did not speak because of a noise are not repeated.
- If you speak while a command runs, the agent can answer you before the
  command ends. The command's result then arrives in the chat and is not
  spoken.
- The browser console shows each session's length and why it closed.
  Lines start with `anam-avatar:`.

## Development

Needs Node 24. `npm ci --ignore-scripts`, then `npm test` and
`npm run build`. `npm run test:browser` connects a call to a fake Anam in
Chromium and Firefox; run `npx playwright install chromium firefox` once
before it. When all tests pass, a commit on `main` pushes the built
package to the branch `release`. OpenClaw installs and updates from that branch:
`openclaw plugins install git:github.com/Xopher00/anam-avatar-plugin@release`.

Each release needs a new version, in `package.json` and `src/version.ts`.
The version is part of the call page's address, so a browser cannot
combine a new panel with an old call page.

| File | Job |
|---|---|
| `src/index.ts` | Runs in the gateway: tokens, call page, call record |
| `src/agent-turns.ts` | Runs in the gateway: starts, steers and cancels the agent's turns |
| `src/control-ui.ts` | The call screen |
| `src/call-session.ts` | One call: turns, speech, change of session |
| `src/call-frame.ts`, `src/call-logic.ts` | The page that runs the Anam SDK. It has its own security policy because the Control UI's policy blocks the SDK |

Background and sources: `RESEARCH.md`.
