# Anam Avatar

OpenClaw feature plugin: the Anam face for your agent.

Client-side custom LLM: Anam is face, ears and voice. Completed
user turns run in the chat session the call panel was opened from;
the sidebar page uses the agent's main session
(`agent:<agentId>:main`). Text, TTS and face are one conversation.

Supply mints session tokens from the pooled Anam accounts; when a
session ends mid-call (cap or account switch), supply mints on the
next account and the page reconnects. No endpoint is registered
with Anam, so new pool accounts need no setup.

The call runs in a plugin-served iframe document
(`/plugins/anam-avatar/call`) with its own CSP, because the Control
UI shell CSP blocks the Anam SDK. It renders full-bleed inside the
plugin page; there is no separate tab.

Settings in openclaw.json, `plugins.entries.anam-avatar.config`:
`supplyUrl` and `personas` (id, label, agentId). See RESEARCH.md.

Build: `npm ci --ignore-scripts && npm run build`.
