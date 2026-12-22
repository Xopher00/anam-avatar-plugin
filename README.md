# Anam Avatar

OpenClaw feature plugin: the Anam face for your agent.

Client-side custom LLM: Anam is face, ears and voice. Completed
user turns run in the chat session the call panel was opened from;
the sidebar page uses the agent's main session
(`agent:<agentId>:main`). Text, TTS and face are one conversation.
Replies are spoken through an SDK talk stream (one stream per
reply), so interruption and delivery failure are the SDK's.

Behaviour contract:

- The Anam SDK owns call state, speech, interruption, delivery and
  history. The plugin forwards SDK events; it keeps no parallel
  call state machine, talk queue or transcript ledger.
- Starting a session tears the previous client down first
  (`removeListener` + `stopStreaming`). Owner stop does the same
  and never remints.
- Only a server close (`CONNECTION_CLOSED_CODE_SERVER_CLOSED_CONNECTION`,
  the session cap / account switch) remints, using a token
  pre-minted on panel open and after each `SESSION_READY`. Every
  other close ends the call with its reason in the record. A reply
  whose delivery fails during that remint is re-sent once on the
  new session, never more.
- Idle ends the call after 300 s without SDK speech or talk-stream
  activity; nothing else re-arms the clock. The status line shows
  the countdown and the last reply's speech-end to talk-sent time.
- Every call writes its record into the session it ran in: a
  "Video call with … started" marker on connect, and on end (any
  reason) duration, end reason, Anam session ids and the transcript
  concatenated from the SDK's per-session history. Search
  "video call" to find it.
- A turn whose session changed under it (`/reset` mid-call) is
  retried once against the fresh session id.

Supply mints session tokens from the pooled Anam accounts. No
endpoint is registered with Anam, so new pool accounts need no
setup.

Named limitations:

- `runEmbeddedAgent` exposes no reply partials, so a completed
  reply is one talk-stream chunk; first-audio latency is the
  model/context turn time, shown in the status line.
- OpenClaw 2026.12.15 exposes no session-transcript append API to
  plugins, so the call record is written as an explicit agent turn
  whose acknowledgement is discarded. It costs a model call at
  call start and end.
- SDK 4.30.1 has no persona-speech event; idle re-arms on user
  speech and talk-stream sending/interruption.
- Presented-text truth (Anam's per-session transcript fetch and
  delete, data-retention choice at mint) is supply-side work not
  yet done; the record uses SDK history as reported.

The call runs in a plugin-served iframe document
(`/plugins/anam-avatar/call`) with its own CSP, because the Control
UI shell CSP blocks the Anam SDK. It renders full-bleed inside the
plugin page; there is no separate tab.

Settings in openclaw.json, `plugins.entries.anam-avatar.config`:
`supplyUrl` and `personas` (id, label, agentId). See RESEARCH.md.

Build: `npm ci --ignore-scripts && npm run build`. Tests:
`npm test` (node:test, fake SDK client, no new dependencies).
