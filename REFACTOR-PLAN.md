# Anam Avatar plugin refactor — plan

Repo: `Xopher00/anam-avatar-plugin` (working clone `~/workspace/anam-plugin-fresh`, main `8e4d908`, v0.5.3 at time of writing — pull and re-check before starting).
Supply/relay repo: `~/workspace/anam-work`. Reference implementation for session changeover behaviour: the owner's Jax app on his VPS (`/home/jax/jax-agent`, read-only). Read it for behaviour, not for code to copy wholesale, and do not name anything in code, comments, or docstrings after it. Call things what they are: the 3-minute session changeover, the delivery record, the cover picture.

## Why this refactor exists

The owner uses this on his phone to talk to his OpenClaw agent through an Anam face. Measured complaints: reply lag, long silence while the agent runs tools, a frozen picture during the session changeover where moving idle footage was supposed to cover the gap, and concurrency refusals when a new session starts before the old one has finished closing. The code review behind this plan found the causes are structural, not tuning:

- Ownership of a call is split three ways. The panel (`src/call-session.ts`) owns timing, tokens and text; the iframe (`src/call-logic.ts`, `src/call-frame.ts`) owns the Anam SDK client and also decides talk-stream lifetime, which answer an interruption kills, and transcript forwarding; the gateway plugin (`src/index.ts`) mints and ends sessions through supply. Nobody owns the whole changeover, and the panel never learns when the frame's old client actually closed.
- The brain link goes through OpenClaw chat events: a `sessions.messages.subscribe` round trip before every `chat.send`, an "awaiting" gate that can drop the reply, status events discarded (that is the tool-call silence), and no way to cancel a run on barge-in.
- The changeover is clock-driven with a `busy` boolean, waits on supply's server-side end call instead of the actual close, classifies concurrency refusals by regex on error message text, and loses any reply text handed to the dying session but not yet heard. There is no record of what Anam actually presented.
- There are no timing logs anywhere, so every latency claim so far is unmeasured.

## Hard constraints

- This stays a native OpenClaw Control UI plugin: page, side panel, header action. Do not turn it into a standalone web app, and do not move the call screen out of the Control UI.
- The iframe stays, for one reason only: the Control UI shell CSP blocks the Anam SDK (measured 2026-12-20, recorded in `RESEARCH.md`). Everything else about the split goes. If you find evidence the CSP situation changed, say so and stop for the owner's decision; do not quietly redesign around it.
- Supply stays external and token-only. The plugin never holds an Anam key. Pooled Anam accounts are separate organisations; one concurrent session per account on the free plan, 180-second session cap. Overlapping old and new sessions on one account does not work — this was tried and Anam refuses. The gap must be covered, not eliminated.
- Do not cut either account-switching path (supply promotion at mint, Loop 2 `/tala-switch`) and do not enable erasure. Those are the owner's decisions.
- Persona records live in supply's database. The plugin translates; it does not own them.
- Plain names in code and comments. No invented jargon, no numbered shorthand, nothing named after other projects.
- One branch, one PR, `./check.sh` equivalent for this repo (`npm test`, `npm run test:browser`, `npm run build`), merged only behind green checks, merged head verified before the next step. Commits carry the owner's identity (`Xopher00`, GitHub noreply email), never agent self-credit.
- Commit, push, merge, deploy, and any live-config change each need the owner's word for that incident. This plan is not that word. Check for an active call before restarting anything he may be using.
- Report only what you observed, at the level you observed it: written, builds, merged, deployed, loaded, works in the owner's actual use are different facts. Label claims measured / read / guess. A cause is measured only if a response body, log, live record, or reproduction establishes it.

## Latitude

This plan states intent, invariants, and what proof looks like. It does not prescribe internal structure beyond the ownership decisions below. If a step's mechanism turns out wrong — an SDK surface behaves differently than read here, a test harness cannot express a case, a simpler shape appears — reason from the intent and the invariants, change the mechanism, and say plainly what you changed and why. What you may not do silently: change the constraints above, weaken a proof, keep a backwards-compatibility layer "just in case", or add machinery (watchdogs, retries, fallbacks) that hides a symptom instead of fixing its cause. If the same fix fails twice, stop, write down what you tried and saw and which assumption the evidence contradicts, and bring that back instead of a third variation.

## Step 0 — Prove the brain link before building on it

Point: item 2 below rests on SDK behaviour read from types and implementation, not observed live. Settle it cheaply first.

What was read (openclaw 2026.12.19, in the plugin's `node_modules`): the feature contract has an events channel — declaring events in `src/contract.ts` makes `defineFeaturePlugin` register a gateway service; `emit` validates against the contract schema and broadcasts `plugin.anam-avatar.<event>` at `operator.read` scope; the panel receives via `host.onEvent`, the same channel chat events use. It is a broadcast to every operator client, not targeted, so events carry a turn id and the panel filters. `api.runtime.agent.runEmbeddedAgent` takes `agentId`, `sessionKey`, `prompt`, `runId`, `abortSignal`, and callbacks `onPartialReply` (`delta`, `replace`), `onBlockReply` (configurable chunking), `onCommentaryText`, `onToolResult`, `onAgentToolResult`, `onAgentEvent`. `toolsAllow` caps tools per run. `sessionPersistence` and transcript hooks exist.

The check: one throwaway turn operation plus one event type, run once against the live gateway, answering four questions with evidence: do events reach the Control UI client, in order, at usable granularity? Does the turn land in the chat transcript the way `chat.send` does? What happens on exec approval mid-run? Does a second turn queue behind a running one or steer it?

Where it may fail: events may not reach the panel (scope, service start order — the emitter throws until the gateway service starts); partial replies may arrive too coarse for speech; the transcript may not appear in chat. Any of those changes item 2's shape, possibly back to a repaired chat link. Report findings before proceeding. Delete the throwaway either way.

Result, 2026-12-29, measured on a local gateway (OpenClaw 2026.12.19) with a fake model, not on the live one:

- Contract events reach the panel in order, about every 100 ms. The turn lands in the chat. An exec approval holds the run, which goes on once approved. A second turn queues.
- An aborted `runEmbeddedAgent` turn leaves no partial answer in the chat; `chat.abort` keeps it.
- The chat link already gives the panel what step 2 wanted: `agent` events carry tool start, progress and end, and `waiting-approval`; `chat.abort` cancelled in 58 ms.
- From words to first text, median of 6: 604 ms by chat, 497 ms by `runEmbeddedAgent`. Subscribing took 9 ms.

The owner decided the same day to repair the chat link and to skip the live check. Step 2 is rewritten accordingly.

## Step 1 — Timing logs, no behaviour change

Point: every later step is judged against numbers. Today `plugin_log` at supply holds endings only.

Log structured lines through the existing `log` operation (1,000-character cap): per turn — speech ended, transcript received, turn sent, first reply delta, first audio; per changeover — reason, retire start, close landed, successor ready, cover shown (moving loop / frozen frame / none), refusal kind. Keep the existing month retention.

Proof: the browser test harness (step 6) shows the lines for a scripted call; one real call by the owner shows them for his path. If a segment cannot be measured from where the code sits, say which and why instead of estimating it.

What the lines hold: `turn {…}` counts in ms from the end of speech, `session change {…}` from the moment the change starts. Two segments differ from the list above:

- First audio is not measured. The SDK has no event for it, and listening to the sound itself needs an `AudioContext`, which can change how a phone plays the call. `firstSpokenMs` is the first text Anam reports as spoken.
- `oldClosedMs` is the end of the SDK's `stopStreaming()`. On a stop, the SDK sends `CONNECTION_CLOSED` before it closes anything, so step 4 must not wait for that event.

## Steps 2 to 6 as built (0.6.0)

On 2026-12-29 the owner chose to rebuild the call screen on maintained libraries instead of repairing it. Where the steps below say otherwise, this holds:

- One state machine (XState) in the call page owns the call, not the panel. The tap that starts the call then lands in the page that plays the video, so the browser lets it play with sound.
- Words go to OpenClaw's `/v1/chat/completions` with the chat's session key. Closing the request cancels the agent. Tool progress still comes as `agent` events.
- The next Anam session waits for supply to end the old one, 5 seconds at most. Supply's code says why: the browser's stop tells Anam nothing.

## Step 2 — Repair the chat link

Point: end the silence during tools and make a run cancellable. The agent turn stays where it is, an ordinary `chat.send` in the chat's own session.

Shape: the panel also listens to the host's `agent` events. Tool start, progress and end, and a waiting approval, become visible state and, past a threshold the owner sets, a short spoken line — never tool names or commands spoken aloud unless the owner says so. Barge-in cancels through `chat.abort`, subject to the owner's policy choice below. Subscribing moves from every turn to the start of the call and each reconnect.

Deleted: subscribe-per-turn, the stop-phrase regex as the only abort path. The awaiting gate stays until a case shows it drops a reply; words sent during an answer were answered in full in step 0.

Where it may fail: `agent` events differing between model providers (step 0 used one fake model); exec approvals are given in chat (the call screen says approval is waiting there — do not invent an approval bridge without the owner's word); a typed chat message during a live call joining the running turn (policy: spoken or silent — owner's choice, default silent until the owner says otherwise).

Proof: scripted call in the harness with fake `agent` and `chat` events including a long tool call — progress visible, no dead air, barge-in cancels.

## Step 3 — One owner in the panel; frame as media renderer

Point: the changeover and delivery decisions need one owner that can see everything: reply state, presented text, close events, refusal kinds.

Shape: the panel's call owner holds the whole call state machine — live, holding for delivery, retiring, starting — and the delivery record: full answer text as deltas arrive, presented text reported by the frame from the SDK's persona message history, interrupted flag. The frame executes commands (start with token, stop, talk text, mute) and reports raw facts (speech started/ended, transcript, presented text, play started, closed, typed error kind). It decides nothing: no talk-stream lifetime policy, no answer tracking, no transcript filtering beyond forwarding. Error classification happens in the frame where the SDK's typed `ClientError`/`ErrorCode` are importable, and crosses as a field, never as message text to regex.

Note the honest limit: presented-remainder tracking is approximate where reply deltas were replaced or the final text differed, because the brain's reply arrives as a delta stream, not one owned text. Occasional repeated or dropped sentence at the changeover is possible. That is the owner's measured-risk decision (below), not exactness to fake.

Deleted: frame controller decision logic, error flattening, `busy` boolean, `pending` text buffer, held-token pool, regex refusal classification, `session++` invalidation tricks.

Proof: unit tests rewritten for the new owner (not extended — the old tests encode the old shape); harness call shows presented text tracking and interruption ending the delivery with the transcript matching what was heard.

## Step 4 — The 3-minute session changeover

Point: this is the owner's most visible defect — frozen picture, lost reply text, concurrency refusals.

Behaviour, in order of importance:
- Delivery-aware timing: the changeover window opens 45 seconds before the cap; a reply mid-delivery holds the change until it resolves or a deadline 10 seconds before the cap forces it. Successor token minted when the window opens, tied to that pending change, discarded on persona/orientation change or call end. (Current code: prefetch 120s, change 150s if not busy, forced 172s.)
- Retire waits for the close to land: frame stops the old client and acknowledges its close event, bounded; only then does the successor start. Supply's `/session/end` stops being the thing waited on — it becomes a non-blocking backstop, or is deleted if step 1/4 evidence shows close-wait plus typed retry produces no refusals across real changeovers. Decide from the log, name the evidence before deleting anything.
- Typed refusal retry with growing waits instead of ending the call; early session death goes through the same restart path, bounded, ending the call only when the ladder is exhausted.
- Cover done properly: idle footage set once per persona, not reloaded per mint (today `idleLoop.src` is assigned on every mint, which reloads it and is the likely frozen-picture cause — step 1's cover logging settles this before building on it); kept playing hidden; successor on a fresh video element beneath an opaque cover; cover fades when the successor's picture starts, bounded. Never fade the live element — mobile browsers pause transparent video.
- Unheard remainder spoken on the successor from the delivery record.

Where it may fail: Anam's cap accounting differing from the panel clock (clock starts at session-ready; running closer to the cap means Anam cuts first more often — the timing log shows it); close acknowledgement never arriving (bounded wait, then typed retry absorbs the refusal); idle footage missing for some avatars (frozen last frame is the fallback, and the log says so).

Proof: harness scripted call with a short fake cap forcing two changeovers mid-reply — remainder spoken once, cover moving, no refusal surfaced; then the owner's real call over 5 minutes.

## Step 5 — Call screen fixes

Point: concrete defects found in review, folded into the same refactor rather than patched around.

- Disabled personas visible (dimmed), editable, re-enableable from the call screen. Today they are filtered from the chips and unreachable — a disabled persona cannot be brought back from the UI at all.
- Voice search as you type, debounced. Today it fires on change.
- Turn state on screen: listening / heard / thinking (with tool name) / speaking, updated on state change. Replaces the single overwritten caption plus per-second status tick. Captions show the current line; the chat remains the transcript.
- Version mismatch reloads the frame automatically once instead of telling a phone to Ctrl+Shift+R; if it recurs, say so in the tab.
- Mute state in one place.
- Persona switching mid-call only if step 4 makes it safe; otherwise the UI says so plainly. Owner's choice whether it is wanted at all.

Proof: re-enable a disabled persona from the phone-sized harness view; scripted call shows each turn state.

## Step 6 — One self-test command

Point: the agent must be able to prove this itself, deterministically, without the owner's phone or real Anam minutes.

The harness already exists: `test/browser/connect.test.mjs` runs the real panel, call page and SDK bundle in Chromium/Firefox against a fake Anam and fake host. Extend it to a scripted call: start, spoken turn, tool call with progress, barge-in mid-reply, forced changeover at a short fake cap, concurrency refusal with retry, end. Fakes for Anam, supply answers, and the agent turn stream. Assertions on what was spoken (talk-stream text), caption/state, delivery record, and timing log lines. Fold `test:browser` into the one command the plan names (`npm test` or a `check.sh` in this repo — pick one, make CI run the same), so green means the whole scripted call passed.

Where it may fail: the fake Anam diverging from real SDK event order (keep the fake's event sequences copied from SDK types and the reference behaviour, and name any sequence that is guessed); browser tests flaking on timing (assert on state transitions and recorded lines, not wall-clock sleeps).

The owner's real call remains the final check. Nothing reaches him as "done" until the suite is green and he has used it; report the furthest proof level by name.

## Owner decisions still open

Ask these when the step that needs them arrives, not all up front:

1. Barge-in: abort the agent run outright, or let it finish silently into chat?
2. Spoken tool progress: wording, threshold, tool names spoken or screen-only?
3. Call stays live or ends when switching to chat view? (Depends on whether the host keeps the panel mounted across navigation — check, don't assume.)
4. Typed chat during a live call: reply spoken or silent?
5. Held remainder approximate (occasional repeated/dropped sentence) or dropped entirely, keeping only text written during the gap?
6. Mid-call persona switching wanted at all?
7. Chat transcript records full reply, or heard-text with an interruption marker?

## Out of scope

- Anam server-side endpoint (registering a custom LLM per pool account): investigated separately; it removes the browser leg but not agent time-to-first-token or tool time, and moves conversation ownership out of the chat. Not part of this refactor unless the owner orders it.
- Supply/relay internals beyond what step 4's evidence requires.
- Jax itself. It is deliberately separate from this infrastructure; read it, do not modify it, do not drag it in.
