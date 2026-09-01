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
- **Only models from the user's chain** (config `chain`, else scoped models).
  Never fall back to the whole catalogue.
- **Never rotate API keys or accounts.** Single account per provider, always
  honour `Retry-After`. This is a scope decision, not an unimplemented feature.
- **Logic stays out of `src/index.ts`.** That file is the only one that touches
  pi; everything else is pure and unit-tested.

## Traps already paid for

- Anything on a timer can fire after the session is gone. `pi.*` then throws
  `ctx is stale` and takes the process down. Guard it, or do not defer.
- `pi.appendEntry()` during `session_start` is emitted before the transcript
  listens and is lost. Defer such records to `before_agent_start`.
- `ctx.ui.confirm()` returns `false` on timeout, so it cannot express "nobody
  answered, carry on". Use `ctx.ui.select()` where a timeout must mean proceed.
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

## Docs

Usage and maintenance notes only.
