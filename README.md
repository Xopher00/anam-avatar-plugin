# Anam Avatar

An OpenClaw plugin that gives your agent an Anam face and voice. You
talk to it in a video call; your agent answers.

Anam hears you, speaks, and shows the face. Your OpenClaw agent does the
thinking. Each thing you say runs in the chat you opened the call from.
From the sidebar page it runs in the agent's main session
(`agent:<agentId>:main`).

**Video call** in a chat's header opens the call page and starts the
call with the persona you chose last. The sidebar page and the side panel
wait for the green button.

## Personas

A persona is a face, a voice and a manner. The records are in the
supply's database. The call screen lists the enabled ones: press a name
to choose it, ⚙ to change it, ＋ to make a new one. These buttons are off
during a call.

- **Agent.** Each persona names the OpenClaw agent that answers. If that
  agent does not exist, the call screen says so and no call starts. If you
  call from a chat of another agent, the call goes to the main session of
  the persona's agent.
- **Picture.** The supply takes at most 3 MB. The call screen makes a
  larger picture smaller. Anam then makes the face; until it is ready, a
  stock face is shown and the call screen says so.
- **Manner.** Choose a preset style or write your own notes. Anam does not
  take both.

## How a call behaves

**Replies.** The agent's text goes to Anam as it is written, so speech
starts before the reply is complete.

**Interrupting.** Anam decides when you speak, when you are done, and
what is noise. It stops its voice when it hears you. What you say goes to
OpenClaw as an ordinary chat message (`chat.send`). When the agent is at
work, OpenClaw gives it your words at its next step and its tools go on.
You hear the answer that knows your new words; the rest of the old answer
is only in the chat. To cancel the work, say only "stop", "cancel" or
"never mind".

**Longer than 3 minutes.** Anam's free plan ends a session after 3
minutes and allows one session at a time. From 2:30 the plugin changes
to a new session at the first pause, and at 2:52 without one. There is a
short gap in which you are not heard: the status shows "One moment…" and
the avatar's idle video plays. Text that the agent writes in the gap is
spoken in the new session. A session that closes by itself is replaced
only when it lasted a minute; otherwise the call ends.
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
| `supplyUrl` | Address of the supply. Only its host is used |

The plugin asks the supply:

| Request | Sends | Gets |
|---|---|---|
| `POST /session` | `persona`, `orientation` | `sessionToken`, `idleVideoUrl`, `faceState` |
| `POST /session/end` | `sessionId` | `ended` |
| `GET /personas` | | `personas` |
| `POST /personas`, `PATCH /personas/<id>` | `caller`, `fields` | `persona` |
| `GET /voices?search=` | | `voices` |

The video is optional. Without one, the last live picture is shown during
a change of session. A refusal is `{"error": {"message": "…"}}`, and the
call screen shows the message. If `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` are set,
they are sent as Cloudflare Access headers.

## Known limits

- A change of session at 2:52 can cut a sentence. The full text is in
  the chat.
- When Anam stops for a noise, the rest of that message is only in the
  chat. The agent's next message is spoken.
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
| `src/index.ts` | Runs in the gateway: requests to the supply, call page, call record |
| `src/persona-ui.ts` | The list of personas and the form to change them |
| `src/control-ui.ts` | The call screen and its link to OpenClaw's chat |
| `src/call-session.ts` | One call: words, answers, change of session |
| `src/call-timing.ts` | The log lines with the times of each turn and each change of session |
| `src/call-frame.ts`, `src/call-logic.ts` | The page that runs the Anam SDK. It has its own security policy because the Control UI's policy blocks the SDK |

Background and sources: `RESEARCH.md`.
