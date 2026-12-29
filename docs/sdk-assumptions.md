# SDK behaviours the tests assume

Checked against @anam-ai/js-sdk 4.31.0. On an SDK upgrade, re-check each
line against the release notes and the SDK source before trusting the tests.

- Event names are the enum values themselves: `SESSION_READY`,
  `DATA_CHANNEL_OPEN`, `MESSAGE_HISTORY_UPDATED`,
  `MESSAGE_STREAM_EVENT_RECEIVED`, `TALK_STREAM_INTERRUPTED`,
  `MESSAGE_DELIVERY_FAILED`, `USER_SPEECH_STARTED/ENDED`,
  `CONNECTION_CLOSED`, `SERVER_WARNING`, `MIC_PERMISSION_DENIED`,
  `INPUT_AUDIO_STREAM_STARTED`. Listeners registered before
  `streamToVideoElement()` see startup events.
- `MESSAGE_HISTORY_UPDATED` carries the full history; one user message can
  appear as several pieces under one id. Only the newest unreported user
  message is a turn (Anam cookbook shape).
- Persona `MESSAGE_STREAM_EVENT_RECEIVED` may carry `correlationId`;
  `content` is the spoken form, which can differ from the text sent
  (numbers read out, symbols dropped).
- `TALK_STREAM_INTERRUPTED` payload is the correlation id string.
  `MESSAGE_DELIVERY_FAILED` payload is `{ messageType, correlationId }`.
- A delivery failure means receipt unconfirmed (~3 s heartbeat-ack
  timeout); the SDK then replaces its signalling socket. A chunk written
  at once goes to the dying socket and fails with it. Anam's resend
  example waits 0.5 s before the first resend attempt; the plugin does
  the same, once, unconfirmed tail only, no `talk()` fallback.
- Talk chunks sent before signalling first opens are queued; after it has
  opened, sending while reconnecting fails the stream instead of queuing.
- `DATA_CHANNEL_OPEN` can fire after `SESSION_READY`; interrupts sent
  before it opens are dropped.
- Concurrency refusal is a typed `ClientError` with
  `CLIENT_ERROR_CODE_MAX_CONCURRENT_SESSIONS_REACHED`.
- The browser fake imitates none of the wire internals above. It answers
  the WebRTC offer, sends session-ready, confirms heartbeats, speaks talk
  chunks and reports speech. Logic tests drive the fake SDK client in
  `test/call-logic.test.mjs` at the event surface.
