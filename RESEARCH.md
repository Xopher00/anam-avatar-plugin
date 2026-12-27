# How call/avatar plugins work in OpenClaw — research, 2026-12-21

Written after shipping a prototype page without doing this first. Sources:
OpenClaw docs shipped with 2026.12.10 (feature-plugins, nodes/talk,
nodes/talk/client-ui, concepts/multi-agent), the LemonSlice OpenClaw
Avatar plugin on ClawHub, and the Anam JS SDK type definitions.

## Anam's own documentation, read 2026-12-22

- [Client-side custom LLM recipe](https://anam.ai/cookbook/custom-llm-client-side):
  the same design as this plugin. It forwards each piece of the reply to
  a talk stream, then ends the stream.
- [Talk commands](https://anam.ai/docs/javascript-sdk/reference/talk-commands)
  and the README of SDK 4.30.1: a stream without text for 15 s is
  closed; an interruption carries the stream's correlation id and can
  arrive late; `CONNECTION_CLOSED` ends every open stream without a
  delivery failure.
- [Interrupting](https://anam.ai/docs/javascript-sdk/reference/interrupt-command):
  Anam stops the persona when the user speaks. Stopping the LLM is ours.
- [Speech events](https://anam.ai/blog/speech-detection-events-conversational-ai):
  `USER_SPEECH_STARTED` fires on sound, before any words.
- [Session duration](https://anam.ai/docs/personas/session/duration) and
  [pricing](https://anam.ai/pricing): 3 minutes and one session at a time
  on Free.
- [Get avatar](https://anam.ai/docs/api-reference/avatars/get-avatar):
  `idleVideoUrl` is a muted idle loop; the link expires after 1 hour.

`anam.ai` did not answer from the laptop, so its pages were read through
search extracts. The recipe and the SDK were read in full.

## What exists already

### LemonSlice OpenClaw Avatar (ClawHub: @lemonsliceai/openclaw-avatar)
Its source was not available on 2026-12-22: the repository is private or
gone, and [a ClawHub issue](https://github.com/openclaw/clawhub/issues/5258)
says the plugin is being retired. The notes below are from 2026-12-21.

The established avatar plugin. FaceTime-style floating avatar with
picture-in-picture, voice-to-voice, lip sync. Architecture:
- Session UI served by the plugin itself at `/plugins/openclaw-avatar/`
  on the gateway origin — not a native Control UI page.
- A sidecar worker process (child_process) runs the LiveKit agent
  runtime, isolated from the gateway process.
- Uses core OpenClaw config for speech: `messages.tts` for playback,
  `tools.media.audio` for transcription. Provider keys (LemonSlice,
  LiveKit) live in `plugins.entries.<id>.config`.
- Install: ClawHub or npm, `plugins.allow`, a setup command
  (`openclaw openclaw-avatar-setup`), gateway restart.
- Type-or-speak input, avatar timeout (60s idle default), progress
  state shown above the avatar in the main view.

### OpenClaw Talk mode (core)
Talk is a first-class mode, not a page:
- Orb overlay: listening follows mic level, speaking follows TTS
  envelope, thinking breathes. Click orb pause/resume, double-click
  stop speaking, X exits.
- Agent choice up front when more than one agent exists (Watch flow);
  the call creates/binds a chat session, transcripts are shown live,
  Mute and End controls, status chimes (listening / call end / ready).
- Browser Talk: `talk.client.create` (client-owned WebRTC or
  provider-websocket) or `talk.session.create` (gateway relay).
- Ending Talk stops listening/playback without cancelling accepted
  agent work.

### Feature plugins (the surface this plugin uses)
A feature plugin owns backend operations and native Control UI: pages,
navigation, session actions, panels, dashboard widgets, header
accessories, or replacements for workspace/session list/composer/
transcript. Native UI runs trusted JS in the Control UI origin with
the operator's gateway authority. All plugin APIs experimental; pin
and test the host version.

### Multi-agent personas
One gateway, many isolated agents: own workspace (SOUL.md, AGENTS.md,
USER.md), state dir, session store. `openclaw agents add <name>`,
roster at `/agents`, manage at Settings → Agents. A call plugin picks
an agentId; face/voice are the plugin's own concern.

## Where this plugin differs, deliberately
- Brain stays client-side (`CUSTOMER_CLIENT_V1`): Anam runs STT, TTS
  and the face; completed turns go to the chosen OpenClaw agent;
  reply text returns via `talk()`. No canon or API key reaches Anam.
- Supply is external: a session token is minted per call from a pooled
  account; face/voice resolve supply-side per persona per account. The
  plugin never holds an Anam key.
- The Anam SDK cannot run in the Control UI page (shell CSP blocks
  api.anam.ai, measured 2026-12-20), so the call runs in a
  plugin-served iframe document with its own CSP — the same
  plugin-served-UI shape LemonSlice uses, embedded instead of
  standalone.

## Design rules taken from the above
1. A call screen, not a form: face fills the stage, name and state
   overlaid, one call/end control, mute beside it.
2. Persona chosen before the call, locked during it.
3. State always visible: not in a call / connecting / live / failed,
   with the real error text on failure.
4. Captions carry the transcript both ways.
5. Turns land in the persona's own session (`anam-avatar:<agent>`).
6. Idle timeout and picture-in-picture are the known next steps
   (LemonSlice defaults: 60s timeout, PiP hangout mode).
