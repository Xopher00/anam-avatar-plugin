# Anam Avatar

An OpenClaw plugin that gives your agent an Anam face and voice. You
talk to it in a video call; your agent answers.

Anam hears you, speaks, and shows the face. Your OpenClaw agent does the
thinking. Each thing you say runs in the chat you opened the call from.
From the sidebar page it runs in the agent's main session
(`agent:<agentId>:main`).

**Video call** in a chat's header opens the call page and starts the
call with the persona you chose last. The sidebar page and the side panel
wait for **Connect**. A browser can refuse to play a video with sound
until you tap the page; the call page then shows **Tap to start**.

## Personas

A persona is a face, a voice and a manner. The records are in the
supply's database. The call screen lists them: press a name to choose it,
the pencil to change it, the plus to make a new one. One that is switched
off is dimmed and cannot be called until you switch it on. During a call
the list is hidden.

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
what is noise. It stops its voice when it hears you. New words cancel the
answer that is under way, with the agent's work on it, and start a new
one. What the agent had written stays in the chat.

**Microphone.** The bars beside the name follow your microphone. If the
browser refuses it, the call screen says so and the call goes on without
it.

**Typing.** The chat button opens what was said and a box to type in.
Typed words count as spoken ones: they stop the voice and are answered
aloud.

**Working.** While the agent uses a tool, the status names it. When a tool
waits for your approval, the status says so; you approve it in the chat.

**Longer than 3 minutes.** Anam's free plan ends a session after 3
minutes and allows one session at a time. From 2:15 the plugin changes
to a new session at the first pause, and at 2:50 without one. There is a
short gap in which you are not heard: the status shows "One moment…" and
the avatar's idle video plays. What was not yet spoken is spoken in the
new session. A session that closes by itself is replaced only when it
lasted a minute; otherwise the call ends. The plugin asks the supply to
end the old session at Anam, and starts the next one at the supply's
answer, or after 5 seconds without an answer. If Anam still refuses, it
tries twice more.

**Ending.** Five minutes without speech end the call. The agent finishes
its answer in the chat while the call page stays open. Closing the page
cancels it.

**Record.** The chat gets "Video call with … started" when the call
connects. When it ends, the chat gets the duration, the reason and the
Anam session ids. These are notices: the agent does not read them in
the chat, but gets the same text as context for a later turn. What was
said is already in the chat, turn by turn.

## Settings

The call page talks to the agent through OpenClaw's chat endpoint, which
is off by default. Set `gateway.http.endpoints.chatCompletions.enabled` to
`true`. The endpoint gives full operator access to anyone who passes the
gateway's login, so keep the gateway behind one. A proxy in front of the
gateway must let the header `x-openclaw-session-key` through.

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

The video is optional. A refusal is `{"error": {"message": "…"}}`, and the
call screen shows the message. If `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` are set,
they are sent as Cloudflare Access headers.

## The face cache

Every mint also caches the idle video in the gateway's state directory, at
`anam-avatar/face-cache/<persona>.mp4` (declared regenerable, so backups may
skip it), and the call page serves it back at
`/plugins/anam-avatar/call/face/<persona>.mp4`. The persona screen plays the
cached file, so looking at a face mints nothing; the token is asked for only
when a call starts. The cache is fresh on every call by definition, a download
that does not finish in 30 s is dropped, and a face no one has called yet
shows nothing until the first call fills it.

## Known limits

- A persona that has never been called shows no moving picture until the first call
  caches its idle video (the chat list still shows the persona's still face).
- A change of session in the middle of an answer can repeat a few words.
- When Anam stops for a noise, the rest of that message is only in the
  chat. The agent's next message is spoken.
- The browser console shows each session's length and why it closed.
  Lines start with `anam-avatar:`.

## Development

Needs Node 24. `npm ci --ignore-scripts`, then `npm test` and
`npm run build`. The tests make calls to a fake Anam in Chromium and
Firefox; run `npx playwright install chromium firefox` once before them. When all tests pass, a commit on `main` pushes the built
package to the branch `release`. OpenClaw installs and updates from that branch:
`openclaw plugins install git:github.com/Xopher00/anam-avatar-plugin@release`.

Each release needs a higher version, in `package.json`, `src/version.ts`
and `openclaw.plugin.json`.
The version is part of the call page's address, so a browser cannot
combine a new panel with an old call page.

| File | Job |
|---|---|
| `src/index.ts` | Runs in the gateway: requests to the supply, call page, call record |
| `src/control-ui.ts` | Shows the call page in OpenClaw and lends it OpenClaw's connection (`src/host.ts`, with comlink) |
| `src/call/` | The call page. It has its own security policy because the Control UI's policy blocks the Anam SDK |
| `src/call/machine.ts` | The states of a call (XState) |
| `src/call/anam.ts`, `src/call/agent.ts` | The Anam session; the agent's answer (`openai`, `p-queue`) |
| `src/call/app.tsx`, `picture-box.tsx` | The screen (React, assistant-ui, media-chrome) |
| `src/call/voice.ts` | Lets assistant-ui's voice controls and chat drive the call |
| `src/call/persona-form.tsx`, `voice-picker.tsx` | The persona form (react-hook-form, TanStack Query) |
| `src/call/components/` | Finished parts of shadcn and assistant-ui, added with shadcn's command-line tool. `ui/bar-visualizer.tsx` is ElevenLabs UI (MIT) at commit `0c342e3` |
| `src/call-timing.ts` | The log lines with the times of each turn and each change of session |

Background and sources: `RESEARCH.md`.
