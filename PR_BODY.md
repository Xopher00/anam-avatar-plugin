# What

The gateway now caches each persona's idle video at every mint, and the persona
screen plays the cached file - so **browsing personas mints nothing**, and the
session token is asked for only when a call actually starts.

- **src/index.ts:** on every `start_session`, the gateway downloads the minted
  idle video once and stores it per persona (face-cache/), serving it back at
  `/plugins/anam-avatar/call/face/<persona>.mp4`. Fresh on every call by
  definition - no invalidation machinery.
- **src/call/app.tsx:** the persona screen probes the cache and plays the
  cached MP4 when present; no call, no mint.
- **src/call/machine.ts:** choosing a persona no longer pre-mints a token; the
  mint happens at call start only (the machine's existing held-token reuse
  logic still applies during session changes).
- **test/call-logic.test.mjs:** new test seen failing first - choosing mints
  nothing, a call start mints once.

# Why

The pre-call flow burned session tokens on people who browse the persona list
without calling - the same leak the Jax app avoided with its local idle.mp4
cache. This brings the cache back, at the cost of one ~1 MB file per persona
on the Sprite disk.

# Known limit

A persona never called on this gateway has no cached face yet; the first call
fills it (README notes this).

# Tests

- npm run test:unit: 21/21 green locally (including the new test)
- npm run check: tsc green
- Browser suite: runs on CI (this Sprite lacks the system libraries; they
  require root the agent does not have)
