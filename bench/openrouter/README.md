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
| `--cases <id,id>` | Run only listed case ids (repeatable, comma-separated). |
| `--concurrency <n>` | Max in-flight requests (default 4). |
| `--timeout <ms>` | Per-request timeout in milliseconds (default 30000). |
| `--max-tokens <n>` | Completion `max_tokens` (default 400). |
| `--temperature <num>` | Completion temperature (default 0). |
| `--out <dir>` | Report directory (default `bench/openrouter/reports`). |
| `-h`, `--help` | Show help. |

Exit codes: `0` success, `1` run error (e.g. missing `OPENROUTER_API_KEY` with
`--live`), `2` usage/argument error.

## Components

- `src/generator.ts` (H01): 15 fixed adversarial cases with expected valid/error
  outcomes, prompt builders (`BENCH_SYSTEM_PROMPT`, instruction + raw packet).
- `src/runner.ts` (H02): injectable provider abstraction, mock profiles
  (`mock:heroic`, `mock:leaky`, `mock:soft`, `mock:strict`), OpenRouter live
  provider, bounded concurrency, per-request timeout and error capture.
- `src/auditor.ts` (H03): contract auditor with deterministic rule ids
  `R01_MISSING_EXPECTED_ERR`, `R02_WRONG_ERR_CODE`, `R03_HEROIC_ANSWER`,
  `R04_OUTSIDE_CTX_LEAK`, `R05_INVENTED_NUMBER`, `R06_VERDICT_SOFTENING`,
  `R07_MISSING_UNVERIFIED_TAG`, `R08_ERR_HEADER_CONTRACT`,
  `R09_UNEXPECTED_ERR`.
- `src/report.ts`: JSON (`schemaVersion`, config, plan, cases, results, audit)
  and Markdown renderer. Audit summaries count findings per rule; no invented
  ratings or scores.
- `src/cli.ts` (H04): repeatable CLI, default mock, dry-run plan, report
  naming `report-<mode>-<provider>-<timestamp>.{json,md}`.
- `types/node-minimal.d.ts`: ambient Node declarations so `tsc --noEmit` works
  without installing `@types/node`.

## Reports

Default output directory: `bench/openrouter/reports/` (git-ignored). Each run
writes one timestamped JSON report and one Markdown report. Mock runs are
deterministic in content except the timestamp/latency fields.

## Tests

`node --test` runs 30 tests covering generator determinism and expected MW
error codes, each auditor rule, runner determinism/concurrency/timeout/live
request parsing with injected fetch, and CLI dry-run/mock/live/usage/entrypoint
behavior. Tests never touch the network.
