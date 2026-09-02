# AGENTS.md

Read `README.md` first for what this extension does and how it is configured.
This file only lists what is easy to get wrong.

## Gate

`npm run check` (tsc + `node --test`). No build step: node runs the TypeScript
directly, so keep to erasable syntax (no enums, no parameter properties) and keep
the `.ts` suffix on relative imports. Tabs, not spaces.

## Invariants

Breaking any of these is a behaviour change, not a refactor:

- **Rotate in `agent_settled` only.** It is the one point where pi is known to be
  finished. Never predict pi's auto-retry, its budget, or its settings.
- **Read `errorMessage`, never rewrite it.** Other extensions rewrite it; this one
  stays compatible with them by not joining in.
- **Only quota and rate-limit failures rotate.** Auth, context overflow, 5xx and
  network failures belong to pi.
- **Record first, then decide.** The cooldown for a failure is written before any
  reason to suppress the switch is consulted. Observing is not acting; a
  suppressed switch that also loses the observation leaves `/quota`, the shared
  state file and the backoff escalation all blind.
- **A manual pick yields once.** A hard-quota failure of the hand-picked model
  itself rotates anyway (`src/override.ts`); picking the same model again inside
  the window is deliberate and is then held, throttles never override a pick, and
  the spent exception must not go on shielding the rest of the chain. Only a
  *manual* re-selection revives the hold: rotation can land back on the picked
  model by itself, and reading that as the user's second choice ends the rotation
  one model in.
- **One attempt per model per run.** A cooldown can expire mid-run, so the chain
  scan skips models that already failed since the user's prompt. Without it,
  rotation bounces between the top entries and never reaches the rest.
- **A run is the user's request, not a turn.** A switch continues by sending a
  message, so pi starts another turn for the same work. Everything counted per run
  — rotation budget, failed models, whether a mutating tool has run — lives in
  `src/run.ts` and survives that boundary; resetting it there makes
  `maxRotationsPerRun` unreachable, lets rotation return to a model that just
  failed, and quietly loosens the `resume` policy the longer the work has been
  moved around.
- **Never rotate API keys or accounts.** Single account per provider, never retry
  before `Retry-After`. This is a scope decision, not an unimplemented feature.
  A stated wait may be *extended* when the same error calls the limit daily or
  monthly (`periodicFloorMs`), because providers do answer a per-day quota with
  "retry in 46s"; it is never shortened.
- **Each escalating guess counts only its own failures.** `periodicFloorMs` and
  both `defaultCooldownMs` guesses escalate on failures of their own kind
  (`periodicFailureCount`, `transientFailureCount`, `hardQuotaFailureCount`);
  `failureCount` is the total and escalates nothing. One shared counter means the
  stated per-minute throttles a model answers all day push its first undated
  budget failure straight to the 24h ceiling, and a throttle after a few budget
  failures into a six-hour hold.
- **Only models from the user's chain** (config `chain`, else scoped models).
  Never fall back to the whole catalogue.
- **Logic stays out of `src/index.ts`.** That file is the only one that touches
  pi; everything else is pure and unit-tested. Run state included: it is state
  with rules, so it belongs in `src/run.ts` where those rules can be tested.

## Traps already paid for

- Anything on a timer can fire after the session is gone. `pi.*` then throws
  `ctx is stale` and takes the process down. Guard it, or do not defer.
- `pi.appendEntry()` during `session_start` is emitted before the transcript
  listens and is lost. Defer such records to `before_agent_start`.
- `ctx.ui.confirm()` returns `false` on timeout, so it cannot express "nobody
  answered, carry on". Use `ctx.ui.select()` where a timeout must mean proceed.
- `after_provider_response` fires only when the provider call returned without
  throwing, and some apis never fire it at all, so by the time a failure is
  classified the last status seen is usually a `200` from an earlier request.
  Only an error status is passed to `classifyQuota()`; a success status would
  suppress the status pi wrote into the error text.
- `pi.sendMessage()` reports a delivery failure to pi, not to the caller, so the
  `try/catch` around it only covers a synchronous refusal.
- `test/pi-parity.test.ts` compares `piWillRetry()` with pi's own classifier. If
  a pi upgrade breaks it, sync the pattern lists in `src/classify.ts`. Do not
  loosen the test: it only guards status wording, and that is the point.

## Keeping up with pi

pi injects its own packages at runtime, so a stale lock cannot break the
extension — only `test/pi-parity.test.ts` goes quiet. Run `npm update && npm run
check` occasionally, or when something misbehaves after a pi upgrade. Running
`check` alone after an upgrade tests nothing new: it only ever sees
`node_modules`.

## Verifying rotation

`test/mock-provider.ts` fails on demand (see README). Drive it with
`pi --mode rpc`, not `-p`: non-interactive modes exit before the continuation
runs, so a switch looks like it did nothing.

Two things that waste a run: the global `quota-rotate.json` chain wins over
`--models`, so point `PI_CODING_AGENT_DIR` at a scratch dir with a mock chain or
the rotation goes to real providers; and pi's own retries (2+4+8s) must finish
before `agent_settled`, so allow ~30s per failing turn or the session is torn
down mid-settle and `pi.*` throws `ctx is stale`.

A second *manual* pick cannot be faked from an extension: `pi.setModel()` in
`before_agent_start` or `message_end` does not take effect for the request that
is already being prepared. Repeat-pick behaviour is covered by
`test/override.test.ts`; end-to-end it needs a real Ctrl+P.

## Docs

Usage and maintenance notes only.
