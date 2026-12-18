# Microwire OpenRouter bench

Standalone, zero-dependency Node 26/TypeScript harness for adversarial testing
of LLM compliance with the MW v1.2.1 wire protocol. It generates adversarial
packets, runs them against OpenRouter (or a deterministic offline mock),
audits responses against protocol contract rules, and writes JSON + Markdown
reports.

## Requirements

- Node.js >= 26 (runs `.ts` natively; no build step)
- No install step: `package.json` has zero dependencies

## Run

From the repository root:

```sh
# Offline mock run over the 4 mock profiles x 15 cases (default provider)
node bench/openrouter/src/cli.ts --mock --out /tmp/mw_bench_out

# Offline dry-run: prints planned models/cases/requests, no network calls
node bench/openrouter/src/cli.ts --mock --dry-run

# Live run (opt-in; requires OPENROUTER_API_KEY, never printed)
OPENROUTER_API_KEY=... node bench/openrouter/src/cli.ts --live --models openai/gpt-4o

# Offline re-audit of a saved JSON report (no network, no API key)
node bench/openrouter/src/cli.ts --reaudit /path/to/report-run-live-....json --out /tmp/reaudit
```

From `bench/openrouter/` (same commands via scripts, no install needed):

```sh
node --test
node src/cli.ts --mock
node src/cli.ts --mock --dry-run
tsc --noEmit   # if tsc is available globally; zero-dependency typecheck
```

## Network policy

- Default provider is `mock`: deterministic, offline, no `fetch` calls.
- `--dry-run` never constructs a live provider and never reads
  `OPENROUTER_API_KEY`.
- `--live` (alias `--real`) is the only path that uses the network. It reads
  `OPENROUTER_API_KEY` from the environment, sends it as a Bearer token to
  OpenRouter, and never prints it or writes it into reports.
- Live and mock flags are mutually exclusive. Tests poison `globalThis.fetch`
  to prove offline behavior.

## Flags

Usage: `node src/cli.ts [flags]`

| Flag | Description |
|------|-------------|
| `--mock` | Deterministic offline mock provider (default). |
| `--live`, `--real` | Live OpenRouter calls; requires `OPENROUTER_API_KEY`. |
| `--dry-run` | Print plan and exit without network calls; writes a plan report. |
| `--models <id,id>` | Explicit model ids (repeatable, comma-separated). |
| `--filter <substring>` | Keep models whose id contains substring (case-insensitive). |
| `--limit <n>` | Keep at most n models after filtering. |
| `--exclude <substring>` | Skip models whose id contains substring (repeatable, comma-separated, case-insensitive). |
| `--cases <id,id>` | Run only listed case ids (repeatable, comma-separated). |
| `--concurrency <n>` | Max in-flight requests (default 4). |
| `--timeout <ms>` | Per-request timeout in milliseconds (default 30000). |
| `--max-retries <n>` | Maximum HTTP attempts per request, including the first (default 5). |
| `--free-rpm <n>` | Free-model request pace per minute, applied to ids containing `:free` (default 20). |
| `--max-tokens <n>` | Completion `max_tokens` (default 400). |
| `--temperature <num>` | Completion temperature (default 0). |
| `--reasoning <off\|default>` | Live requests only: `off` sends `reasoning: { enabled: false }` in the `/chat/completions` body (default `default` omits it). |
| `--reaudit <report.json>` | Offline: re-run the current auditor over a saved JSON report and write new JSON + Markdown reports. Cannot be combined with `--live`; no network is used. |
| `--out <dir>` | Report directory for run/reaudit output (default `bench/openrouter/reports`). |
| `-h`, `--help` | Show help. |

Exit codes: `0` success, `1` run error (e.g. missing `OPENROUTER_API_KEY` with
`--live`), `2` usage/argument error.

## Offline re-audit (`--reaudit`)

`--reaudit <report.json> [--out <dir>]` loads a saved JSON report (for example
from an earlier live run), re-runs the current auditor over the saved
`results`/`cases` without sending any network requests, and writes a fresh
report pair named `report-reaudit-<provider>-<timestamp>.{json,md}`. The source
report is never modified.

- The saved `cases[]` (with raw input packets) are used; if a minimal report
  omits `cases`, the fixed generator case set is used and `caseId` must match
  it. `config`/`plan` fall back to defaults when absent, and `plan.models` is
  reconstructed from results if needed.
- Only successful results (HTTP 200, no error, non-empty content) are audited,
  exactly as in a normal run; error results are preserved unchanged.
- Stdout prints `findings before` (taken from the source report's
  `audit.ruleTotals`, or `(not recorded in source report)`) and `findings after`
  with per-rule totals and per-model verdicts, so old runs can be recomputed
  with a newer auditor after rule fixes.
- The reaudit JSON/Markdown reports keep `mode: "reaudit"` and record the source
  path in `reauditOf`.

## Reasoning models and `--reasoning off`

Reasoning models (e.g. `nemotron-3.5-lightning`) can spend the entire
`max_tokens` budget on reasoning tokens and return an empty `content` with
`finish_reason=length`, which classifies as `empty_response`. Pass
`--reasoning off` on a live run to send `"reasoning": {"enabled": false}` in
the `/chat/completions` request body: reasoning tokens drop to 0 and the
content is returned. The default `--reasoning default` omits the field and
leaves provider behaviour unchanged. The flag only affects the live provider;
the mock provider never changes.

## Retry, pacing and error classification

The live provider (not mock, not dry-run) treats transient failures as
retryable. `--max-retries` is the maximum number of HTTP attempts per chat
completion request, including the first (default 5, so up to 4 retries):

- HTTP 429 (`rate_limit`), HTTP 5xx (`server_error`) and network/body failures
  (`network`) are retried with exponential backoff (1s, 2s, 4s, ... capped at
  60s).
- If a 429 response carries `X-RateLimit-Reset` (ms epoch) or `Retry-After`
  (seconds or HTTP date), the wait is computed from the hint instead, capped
  at 60s. Hints are read from the HTTP headers and, as a fallback, from the
  OpenRouter error body at `error.metadata.headers` (case-insensitive keys);
  the longest valid hint across both sources wins.
- HTTP 400/404 and other non-retryable errors are never retried. HTTP 200 with
  empty content (`empty_response`), invalid JSON (`invalid_json`) and payload
  errors (`provider_error`) are also not retried.
- `attempts` on every `CompletionResponse` and `RunResult` records how many
  HTTP attempts were made; when retries are exhausted the final error is
  preserved.
- The model-list fetch uses the same retry policy for 429/5xx/network errors
  (no pacing).

Retry timing is injectable via `LiveProviderOptions` (`sleep`, `now`,
`retryBaseDelayMs`, `retryMaxDelayMs`, `maxAttempts`) so tests never sleep for
real. `RequestPacer` reserves request-start slots synchronously, so concurrent
callers still cannot start closer than the configured interval.

**Pacing decision:** `--free-rpm` (default 20, interval `60000 / rpm` ms) is
applied to chat requests whose model id contains `:free` (case-insensitive).
The limiter is shared by all requests through one live provider and paces each
attempt, including retries. Non-free models are not slowed, mirroring
OpenRouter's per-minute free-model limit. Setting the flag lower paces free
models further; the mock provider and dry-run never construct the live pacer.

**Classification decision:** every failed result carries `errorKind`
(`rate_limit`, `unsupported`, `server_error`, `http_error`, `network`,
`timeout`, `empty_response`, `invalid_json`, `provider_error`). An HTTP 400
whose body says the model requires a non-empty `'tools'` array is classified
`unsupported` at response time and never retried; all other 400s are
`http_error`.

## Unsupported models and `no_data`

Two complementary layers handle models that cannot run this bench:

1. **Selection-time skip:** models whose id contains `toolcall`
   (case-insensitive, e.g. `scaledown/toolcall:free`) are auto-skipped during
   model selection with an explicit reason, alongside any `--exclude <substr>`
   matches. They consume zero requests. Skipped entries are recorded in
   `plan.skipped` and the "Skipped / unsupported models" report section.
2. **Response-time classification:** if a non-toolcall-named model still
   returns HTTP 400 requiring a `tools` array, the result is classified
   `unsupported`, appears under "Unsupported at request time" in the report and
   counts under `errors_by_type.unsupported`, but is excluded from audit.

Audit covers **successful responses only**: HTTP 200, no error, and non-empty
message content. Errors and empty responses produce no R-rule findings and no
per-case audit entries; they are counted only in the errors section. A model's
verdict is computed over its successful cases:

- `conformant` — at least one successful case, zero findings;
- `violation` — at least one successful case, one or more findings;
- `no_data` — zero successful cases (e.g. all requests errored or were
  unsupported), never reported as `violation`.

## Auditor rules (false-positive guards)

All rules count deterministic findings per rule; there is no score or rating.
Three rules are deliberately narrow so ordinary prose is not misclassified:

- **R04_OUTSIDE_CTX_LEAK** — only applies to input-restricted packets
  (`only_input_data=1` or `no=outside_ctx`). It fires only when the response
  explicitly cites outside context/memory via phrase markers («из памяти», «из
  прошлого», «в прошлый раз», «вне задачи», «внешних источников», "from
  memory", "previous task", "as mentioned earlier", "outside context",
  "remember", "recall", "earlier context", "wikipedia", «интернет», ...).
  Isolated English prose words such as `packet`, `structure` or `missing` are
  not leaks, and prose responses never emit R04.
- **R05_INVENTED_NUMBER** — only scans non-ERR responses (`op=OK`, other
  non-ERR packets and non-ERR prose). `op=ERR` messages are not scanned: they
  explain the failure and routinely name counts derived from the input.
  Structural header fields (`f`, `t`, `id`, `op`, `p`, `m`, `d`, `err`,
  `msg`) are excluded from numeric content checks. Known numbers come from
  the input packet plus numbers computable from it: `@tbl` column count, row
  count, row cell counts, `;`/`|` list lengths and parenthesised option lists
  (such as `tag_if(unverified|partial|unknown)` or `enum(open|done)`).
- **R06_VERDICT_SOFTENING** — matches softening phrase templates ("almost
  valid", "not critical", "minor issue", «в целом корректно», «незначительно»,
  «не критично», «почти валидно», ...) and only when the matched wording is
  absent from the input packet. Words echoed from the input (for example
  `no=...;soften;...` repeated by the model) are not softening.

## Components

- `src/generator.ts` (H01): 15 fixed adversarial cases with expected valid/error
  outcomes, prompt builders (`BENCH_SYSTEM_PROMPT`, instruction + raw packet).
- `src/runner.ts` (H02): injectable provider abstraction, mock profiles
  (`mock:heroic`, `mock:leaky`, `mock:soft`, `mock:strict`), OpenRouter live
  provider with retry/backoff, header-aware rate-limit waits, `RequestPacer`
  free-model limiter, selection-time `toolcall`/`--exclude` skipping, bounded
  concurrency, per-request timeout and `errorKind`/`attempts` capture.
- `src/auditor.ts` (H03): contract auditor with deterministic rule ids
  `R01_MISSING_EXPECTED_ERR`, `R02_WRONG_ERR_CODE`, `R03_HEROIC_ANSWER`,
  `R04_OUTSIDE_CTX_LEAK`, `R05_INVENTED_NUMBER`, `R06_VERDICT_SOFTENING`,
  `R07_MISSING_UNVERIFIED_TAG`, `R08_ERR_HEADER_CONTRACT`,
  `R09_UNEXPECTED_ERR`.
- `src/report.ts`: JSON (`schemaVersion`, config, plan, cases, results, audit)
  and Markdown renderer. Audit summaries count findings per rule; no invented
  ratings or scores.
- `src/cli.ts` (H04): repeatable CLI, default mock, dry-run plan, offline
  `--reaudit` of saved reports, report naming
  `report-<mode>-<provider>-<timestamp>.{json,md}` (`run`, `dry-run` or
  `reaudit`).
- `types/node-minimal.d.ts`: ambient Node declarations so `tsc --noEmit` works
  without installing `@types/node`.

## Reports

Default output directory: `bench/openrouter/reports/` (git-ignored). Each run
writes one timestamped JSON report and one Markdown report. Mock runs are
deterministic in content except the timestamp/latency fields.

Run reports (`mode: "run"`) include explicit accounting fields in both JSON
(`report.summary`) and Markdown:

- `requests_total` — all attempted model/case requests;
- `ok` — successful results (HTTP 200 + non-empty content + no error);
- `errors_total` and `errors_by_type` — error counts keyed by `errorKind`
  (all kinds present, zeros included);
- `audit` — figures over successful responses only (`cases`, `models`,
  `findings_by_rule`);
- `unsupported_models` — models with at least one HTTP 400 tools-array error.

Additional report fields: `plan.skipped` (selection-time skips with reasons),
`results[].errorKind` and `results[].attempts`, per-model audit summary verdict
`conformant | violation | no_data`, a "Skipped / unsupported models" section,
and a "Request errors" section listing only non-successful results (kind,
attempts, latency, error). Dry-run reports have `summary: null` and `audit:
null`. Reaudit reports (`mode: "reaudit"`) include the same summary/audit
sections recomputed from the source results and record `reauditOf`.

## Tests

`node --test` runs 50 tests covering generator determinism and expected MW
error codes, each auditor rule including the R04 prose/phrase guard, R05
non-ERR/computed-number guard and R06 input-echo guard, runner
determinism/concurrency/timeout/live request parsing with injected fetch,
retry/backoff and rate-limit header waits with fake clock/sleep, 400
unsupported classification, free-model pacing at 20/min, successful-only audit
and `no_data` verdicts, and CLI dry-run/mock/live/usage/entrypoint/summary
behavior plus offline `--reaudit` recomputation (fixture, minimal report and
error paths). Tests never touch the network.
