# pi-quota-rotate

A [pi](https://pi.dev) extension that switches to the next model in a chain you
define when the current one runs out of quota, then picks the interrupted work
back up instead of leaving you with a failed turn.

Free API tiers run out. When they do, pi stops with a provider error and you
switch models by hand (Ctrl+P) and retype "carry on". This extension does that
part for you, remembers which models are still cooling down, and tells you when
there is nothing left to switch to.

```
[quota-rotate] google/gemini-2.5-flash → groq/llama-3.3-70b  (daily or monthly limit reached)
```

## Install

```bash
pi install git:github.com/meinside/pi-quota-rotate
```

Pin a tag or commit if you prefer:

```bash
pi install git:github.com/meinside/pi-quota-rotate@v0.0.3
```

From a local checkout, without cloning or pushing anywhere:

```bash
pi install /path/to/pi-quota-rotate
```

Or try it for one run:

```bash
pi -e /path/to/pi-quota-rotate
```

Run `/reload` afterwards, or restart pi. Nothing is downloaded on install: the
only imports are pi's own packages, which pi provides to extensions directly.

## Setup

The extension only ever selects models **you** listed, so it needs a chain. It
reads one from either of these, in this order:

1. `chain` in `quota-rotate.json` (see below).
2. The session's scoped models — `pi --models a,b,c` or the `enabledModels`
   setting, the same list `/scoped-models` and Ctrl+P cycle through.

With neither, rotation stays off and pi behaves exactly as before.

A configured chain is worth setting up even if you already scope models: the
chain is an ordered preference list, so put the model you actually want first
and the fallbacks after it.

### `quota-rotate.json`

Global at `<pi agent dir>/quota-rotate.json` (usually `~/.pi/agent/`), optionally
overridden per project at `<project>/.pi/quota-rotate.json` — the project file is
read only when the project is trusted. Both may either be a bare object or wrap
the settings in a `quotaRotate` key.

```json
{
  "chain": [
    "google/gemini-2.5-flash",
    "groq/llama-3.3-70b",
    "cerebras/qwen-3-coder"
  ],
  "maxRotationsPerRun": 4,
  "waitAndResume": false
}
```

| Setting | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Turn the extension off without uninstalling it |
| `chain` | `[]` | Rotation order as `provider/modelId`. A trailing `*` matches a model id prefix (`google/gemini-2.5-*`). Empty falls back to scoped models |
| `maxRotationsPerRun` | `4` | Switches allowed per user prompt — counted across the continuations a switch triggers, so a chain longer than this stops partway and says so. Raise it to walk a longer chain in one turn. When it runs out the session is still stepped off the exhausted model, so the next prompt does not spend a request rediscovering the limit |
| `resume` | `"always"` | Whether a switch also continues the work: `"always"`, `"ask"`, `"unless-tools-ran"`, `"never"` (see below) |
| `waitAndResume` | `false` | When every model is blocked, wait for the earliest cooldown to expire and continue automatically instead of stopping |
| `defaultCooldownMs.transient` | `60000` | Assumed wait after a rate limit that came with no `Retry-After` |
| `defaultCooldownMs.hardQuota` | `21600000` | Assumed wait after a budget or daily limit with no stated reset |
| `periodicFloorMs` | `1800000` | Shortest cooldown for a failure the provider itself calls a daily or monthly limit, however soon it asks to be retried (see below) |
| `manualOverrideGraceMs` | `900000` | How long picking a model by hand suppresses automatic rotation (see below) |
| `classify.hardQuota` | `[]` | Extra regexes that mean "out of quota" |
| `classify.transient` | `[]` | Extra regexes that mean "throttled" |
| `recordUnmatched` | `true` | Collect error shapes no pattern recognized, for `/quota unmatched` |

`QUOTA_ROTATE_DIR` moves the state file somewhere other than
`<pi agent dir>/quota-rotate/`.

### Picking a model by hand

Choosing a model with Ctrl+P is an instruction, so rotation stays out of the way
for `manualOverrideGraceMs` afterwards. That instruction assumes the model can
answer, though, so it yields **once**: if the model you picked is itself the one
that runs out of quota, the extension moves on rather than leaving you with a
dead turn — which is the work it exists to save you.

Picking that same model again inside the window is a considered decision, since
`/quota` shows it cooling down, and it is then held for the rest of the window,
quota failures included. Only your own second pick counts as that decision:
rotation may come back to the model on its own once its cooldown expires, and
that does not revive the hold. A short throttle (`⏳`) never overrules your pick:
pi waits it out. `/quota off` holds everything, indefinitely. When a hold does
stop a rotation, the session says so rather than leaving a dead turn unexplained.

### When the provider's own answer is not usable

Google's free tier answers a *daily* limit with `Please retry in 46s` and a
`quotaId` of `GenerateRequestsPerDayPerProjectPerModel-FreeTier`. Taken at face
value, that 46s puts an exhausted model back at the top of the chain within the
same turn, and rotation ping-pongs between the first two entries instead of
moving down the list. So when the error itself describes a per-day or per-month
window, the stated delay is treated as a lower bound and the model is set aside
for at least `periodicFloorMs` (shown as an estimate, `~`, in `/quota`). Nothing
else is affected: a per-minute throttle keeps the provider's own delay.

Repeating that failure lengthens the guess (`periodicFloorMs`, then 5x, 30x, and
a 24h ceiling), because the provider never says when the window actually rolls
over. Only failures that named a long window count towards it: the same model
also answers ordinary per-minute throttles, and letting those escalate the daily
guess made the first genuine daily failure start at 15h and hold the model long
after its quota had reset.

The two `defaultCooldownMs` guesses are kept apart in the same way, and for the
same reason: each escalates on failures of its own kind only. A model that
answered three per-minute throttles has not said anything about its daily budget,
so the first budget failure that comes with no reset time starts at
`defaultCooldownMs.hardQuota` rather than at the 24h ceiling — and a throttle
arriving after a few budget failures is still held for a minute, not six hours.

On top of that, a model that already failed during the current run is not tried
again in that run even if its cooldown expires meanwhile — `/quota` shows it as
`↺ tried this run`. Waiting a cooldown out (`waitAndResume`) clears that, since
waiting is the whole point of a second attempt.

A "run" here means the work behind one prompt of yours, not one agent turn: a
switch continues by sending a new message, so pi starts another turn for the same
task. The rotation budget, the failed-model set and "has anything with side
effects run yet" are all counted across that boundary and reset when you type
something new.

### Continuing the work

After a switch the new model is asked to carry on. Since a coding turn may have
already edited files or run commands, `resume` decides how much freedom that gets:

| Value | Behaviour |
|---|---|
| `"always"` | Always continue. The new model is told to state what is already done before acting |
| `"ask"` | If something with side effects has run, offer a choice and continue after 30s of no answer |
| `"unless-tools-ran"` | If something with side effects has run, switch the model but leave the continuation to you |
| `"never"` | Only ever switch the model |

Runs that have only been reading continue under every value except `"never"`.
Read-only means pi's own read-only tools (`read`, `grep`, `find`, `ls`); anything
else, including tools from other extensions and MCP servers, counts as having
side effects.

## Commands

| Command | Effect |
|---|---|
| `/quota` | Show the chain, each model's state, and where rotation currently sits |
| `/quota off` · `/quota on` | Pause or resume automatic rotation for this session |
| `/quota reset [provider/model]` | Clear a cooldown you know has expired (all of them with no argument; a model with nothing recorded is reported, not silently "cleared") |
| `/quota unmatched` | List error shapes no pattern recognized, most frequent first |

```
quota-rotate  auto-rotate on  ·  chain from config  ·  1/4 rotations this run

  1. google/gemini-2.5-flash  ⛔ exhausted  until ~14:22 (5h 12m left, daily or monthly limit reached)
  2. groq/llama-3.3-70b       ⏳ cooling    until 13:51 (1m 30s left, rate limited)
▶ 3. cerebras/qwen-3-coder    ● in use
  4. openai/gpt-5-mini        — no credentials
```

`⛔` is a budget or daily limit, `⏳` a short throttle. A `~` before the time
means the extension guessed the duration; without it, the provider stated it.

## What you see when it acts

- **A switch**: a warning toast, a permanent record in the transcript (kept out
  of the LLM's context), and the footer showing the new chain position.
- **A switch without continuing** (`resume` says so): the same record plus a
  panel above the editor saying the work is waiting for you.
- **Everything blocked**: an error toast plus a panel above the editor listing
  when each model is expected back. The panel clears itself once one is.
- **At startup**: if the model pi selected is still cooling down from an earlier
  session, it is replaced before the first request and the switch is recorded.

In `--print` and `--mode json` runs there is no UI to write to, so only the
transcript records are produced.

## How it works

Understanding two decisions explains most of the code.

**Rotation happens in `agent_settled`, and nowhere else.** That event fires only
when pi will not continue on its own — after its auto-retry budget is spent,
after compaction, after queued messages are drained. Acting earlier would mean
predicting whether pi is about to retry, which depends on pi's retry settings, on
how much of its retry budget the turn already used, and on whether another
extension rewrote the error message. None of that is observable from an
extension, so the extension does not try: it waits for the one signal that is
unambiguous.

**The error message is only read, never rewritten.** Other extensions do rewrite
it (that is how they make pi retry things it otherwise would not). Since this one
only reads, it works the same whether those are installed or not, and in any load
order. Their annotations — a trailing `[some-tag] ...` block — are stripped before
classification so they cannot skew it.

The rest follows from those:

- **Classification** works on the error text, the HTTP status, `Retry-After` and
  `X-RateLimit-Reset`.
  A status is only taken from the response that actually failed: pi reports a
  provider response once the call came back without throwing, so the last status
  it saw is usually a `200` from an earlier request, and reading that as evidence
  would hide the status pi wrote into the error text itself.
  A *window reset* is the one exception kept from a successful response, because a
  gateway can answer `200`, start streaming and only then report a rate limit
  inside the stream — OpenRouter documents exactly this for its free tier — and the
  headers of that `200` are the only place the window boundary was ever stated. It
  is used only for a limit the error itself calls daily or monthly, and only when
  the provider stated no wait for the failure, so a stale per-minute window can
  never shorten a cooldown. A gateway that instead copies the same headers into
  the *failing* response's own body (OpenRouter puts them under
  `error.metadata.headers`) carries no such staleness, so that copy is read for
  any failure, not only a periodic one.
  Provider-specific knowledge is deliberately thin: pi reaches dozens of providers
  through only a handful of error body shapes, and the fields worth reading
  (`error.type`, `error.status`, `error.code`, `retryDelay`) are the same names at
  different depths, so one recursive walk covers all of them.
- **Only quota and rate-limit failures rotate.** Auth failures, context overflow,
  server errors and network trouble are pi's business; switching models would not
  fix them and would only confuse the transcript.
- **A failure is recorded even when the switch is suppressed.** Learning that a
  model is out of quota and acting on it are separate: whatever holds a switch
  back — `/quota off`, a manual pick, the per-run rotation limit — the cooldown is
  still written. Otherwise `/quota` would show an exhausted model as ready, other
  pi processes would spend a request rediscovering it, and the escalating backoff
  would never count the failure.
- **Cooldowns are estimates.** Providers rarely report remaining quota, so a
  model that just failed is set aside for as long as it said to wait, or for a
  default that grows on repeated failures of the same kind (1 min → 5 → 30 → 6 h).
  A wrong guess
  costs one wasted request, which is the reason estimating is acceptable here.
  A provider-stated wait is never shortened; it is only ever extended, and only
  when the same error calls the limit daily or monthly.
- **Cooldowns outlive the session.** A new session that would start on a model
  known to be exhausted is moved to a usable one before its first request.
- **The thinking level is carried across switches.** pi recomputes it from the
  new model's own setting, which would otherwise quietly drop what the session
  was running at.
- **The failed assistant turn is dropped from context** before the next request.
  It carries no content the new model can use, and a different provider may
  reject a partial one outright. pi does the same thing when it retries.
- **State is shared between running pi processes.** The state file is append-only
  JSONL, so when one session learns a model is exhausted, others skip it too.

## Development

No build step: node runs the TypeScript directly.

```bash
npm install
npm run check     # typecheck + tests
```

`test/mock-provider.ts` registers a provider that fails on demand, so rotation can
be exercised without touching a real one:

```bash
QUOTA_MOCK='{"quota-mock/a":["quota"],"quota-mock/b":["ok:done"]}' \
QUOTA_ROTATE_DIR=./.tmp-state \
pi --mode rpc --no-session -e ./test/mock-provider.ts -e . \
   --models quota-mock/a,quota-mock/b --model quota-mock/a
```

Then send `{"type":"prompt","message":"hello"}` on stdin. Script values per model
are `quota`, `rate`, `server` and `ok:<text>`, consumed in order.

Notes for anyone changing this:

- `src/index.ts` is the only file that touches pi. Everything else
  (`classify.ts`, `cooldown.ts`, `chain.ts`, `policy.ts`, `render.ts`, `run.ts`,
  `state.ts`, `config.ts`) is pure and unit-tested, so behaviour changes belong
  there.
- `run.ts` holds what is counted per *run* rather than per turn. A switch
  continues by sending a message, which starts another turn for the same work, so
  the rotation budget, the models already tried and "has a mutating tool run" all
  have to cross that boundary.
- `classify.ts` keeps two separate functions: `classifyQuota()` decides whether
  and for how long to set a model aside, while `piWillRetry()` mirrors pi's own
  classifier purely so the status line can say "waiting for pi's retry". Nothing
  depends on `piWillRetry()` being right; `test/pi-parity.test.ts` compares it
  against pi's real implementation, so if a pi upgrade makes it drift, sync the
  pattern lists and move on.
- Provider-specific wording lives in the pattern lists, not in branching code.
  Adding a provider should mean adding a pattern or nothing at all — anything
  unrecognized is recorded by `/quota unmatched` with a real sample to work from.
- The state file is append-only with a tolerant reader on purpose. Rewrites are
  confined to one fold at session start, via a temp file and rename, so an
  interrupted fold leaves the previous file intact.
- Anything deferred to a timer must assume the session is already gone by the
  time it fires, and guard accordingly.

## Limitations

- Remaining quota cannot be queried, only inferred from failures. The first
  request after a cooldown expires may fail again; that is what the escalating
  backoff is for.
- A daily limit still costs pi's own retry attempts first (a few seconds of
  backoff) when pi classifies the error as transient. Setting
  `"retry": {"enabled": false}` in pi's settings makes rotation immediate at the
  cost of losing pi's retries for genuinely transient failures.
- Rotating between providers invalidates prompt caches and can change the context
  window. Order the chain so the models are roughly interchangeable for your work.
- Sessions that mix providers can hit provider-specific serialization limits
  (reasoning blocks, tool-call id formats) that no extension can paper over.
- In `--print` and `--mode json` runs pi exits once the initial prompt is done,
  so a switch still applies but the continuation may not get to finish.

## Scope

The extension rotates **models within one account per provider**, using the
credentials pi already has. It does not rotate API keys or accounts, and it
always honours `Retry-After`. Rotating keys to stretch a free tier is what
provider terms of service tend to prohibit, so it is deliberately not
implemented.

## License

MIT
