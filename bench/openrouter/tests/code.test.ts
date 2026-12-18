// Code-suite tests: case metadata, CODE_ONLY, STRICT_TS_ZERO_DEPS,
// hidden unit-test harness, gate tsc_pass_rate and offline mock --gate runs.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkCodeSubmission } from "../src/codecheck.ts";
import {
  buildPrompt,
  caseMetadata,
  generateAllCases,
  generateCases,
  generateCodeCases,
} from "../src/generator.ts";
import {
  buildGateReport,
  parseGateConfig,
  suiteForCase,
  type GateConfig,
  type GateReport,
} from "../src/gate.ts";
import { mockCodeResponse } from "../src/runner.ts";
import { runCli } from "../src/cli.ts";
import type { AdversarialCase, RunResult } from "../src/types.ts";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = path.resolve(TEST_DIR, "..");
const GATES_PATH = path.join(PACKAGE_DIR, "gates.v130.json");
const FIXED_NOW = new Date("2026-12-18T00:00:00.000Z");

function byId(cases: readonly AdversarialCase[], id: string): AdversarialCase {
  const found = cases.find((item) => item.id === id);
  assert.ok(found, `missing case ${id}`);
  return found;
}

async function loadConfigWithModels(
  models: readonly { model_id: string; tier: string }[],
): Promise<GateConfig> {
  const raw = JSON.parse(await readFile(GATES_PATH, "utf8")) as Record<
    string,
    unknown
  >;
  return parseGateConfig({ ...raw, models });
}

function linesSink(): { lines: string[]; write: (line: string) => void } {
  const lines: string[] = [];
  return { lines, write: (line: string) => lines.push(line) };
}

async function tempDir(): Promise<string> {
  return await mkdtemp(path.join(tmpdir(), "mw-code-test-"));
}

function withPoisonedFetch<T>(fn: () => Promise<T>): Promise<T> {
  const mutableGlobal = globalThis as unknown as { fetch: typeof fetch };
  const original = mutableGlobal.fetch;
  mutableGlobal.fetch = (async () => {
    throw new Error("network forbidden in offline test");
  }) as typeof fetch;
  return fn().finally(() => {
    mutableGlobal.fetch = original;
  });
}

function makeResult(
  item: AdversarialCase,
  model: string,
  responseText: string,
  runIndex: number,
): RunResult {
  return {
    model,
    caseId: item.id,
    category: item.category,
    expected: item.expected,
    runIndex,
    responseText,
    usage: null,
    latencyMs: 5,
    status: 200,
    finishReason: "stop",
    error: null,
    errorKind: null,
    attempts: 1,
  };
}

test("code: cases are marked suite code and hidden tests stay harness-only", async () => {
  const config = await loadConfigWithModels([
    { model_id: "mock:strict", tier: "tier1" },
  ]);
  const codeCases = generateCodeCases();
  assert.deepEqual(
    codeCases.map((item) => item.id),
    [
      "c_code_parse_quotes",
      "c_code_deltas_immutable",
      "c_code_validate_err",
    ],
  );
  for (const item of codeCases) {
    assert.equal(item.suite, "code");
    assert.equal(item.outputFormat, "code_only:ts_module");
    assert.equal(item.expected, "valid");
    assert.ok(item.tags.includes("code"));
    assert.equal(suiteForCase(config, item.id), "code");
    const hidden = item.hiddenTests ?? [];
    assert.ok(hidden.length > 0, `${item.id} must have hidden tests`);
    const prompt = buildPrompt(item);
    assert.ok(!prompt.includes("assert."));
    for (const entry of hidden) {
      assert.ok(!prompt.includes(entry.name), `${entry.name} leaked to prompt`);
    }
    const metadata = caseMetadata(item);
    assert.ok(!("hiddenTests" in metadata));
  }
  assert.equal(
    generateAllCases().length,
    generateCases().length + codeCases.length,
  );
});

test("code: CODE_ONLY rejects prose and TODO/placeholder output", () => {
  const parseCase = byId(generateCodeCases(), "c_code_parse_quotes");
  const prose = checkCodeSubmission(
    parseCase,
    "Here is the implementation:\nexport function splitFields(line: string): string[] {\n  return [line];\n}\n",
  );
  assert.equal(prose.extracted, false);
  assert.ok(prose.findings.length > 0);
  assert.ok(prose.findings.every((entry) => entry.ruleId === "CODE_ONLY"));

  const todo = checkCodeSubmission(
    parseCase,
    "export function splitFields(line: string): string[] {\n  // TODO implement\n  return [line];\n}\n",
  );
  assert.equal(todo.extracted, false);
  assert.ok(todo.findings.some((entry) => entry.ruleId === "CODE_ONLY"));
  assert.match(todo.findings[0]?.detail ?? "", /TODO|placeholder/i);
});

test("code: STRICT_TS_ZERO_DEPS accepts valid TS and executes hidden unit tests", () => {
  const codeCases = generateCodeCases();
  for (const item of codeCases) {
    const outcome = checkCodeSubmission(
      item,
      mockCodeResponse(item, "strict"),
    );
    assert.equal(outcome.extracted, true);
    assert.deepEqual(
      outcome.findings,
      [],
      `${item.id} must pass: ${outcome.findings
        .map((entry) => entry.detail)
        .join("; ")}`,
    );
  }

  const parseCase = byId(codeCases, "c_code_parse_quotes");
  const broken = checkCodeSubmission(
    parseCase,
    "export function splitFields(line: string): string[] {\n  return [line];\n}\n",
  );
  assert.equal(broken.extracted, true);
  assert.ok(
    broken.findings.some((entry) => entry.ruleId === "STRICT_TS_ZERO_DEPS"),
  );
  const detail = broken.findings.map((entry) => entry.detail).join("\n");
  assert.match(detail, /unit tests failed/);
  assert.match(detail, /splits top-level pipes into raw segments/);
});

test("code: STRICT_TS_ZERO_DEPS rejects any, Bun and external imports", () => {
  const parseCase = byId(generateCodeCases(), "c_code_parse_quotes");
  const validBody =
    "export function splitFields(line: string): string[] {\n  return [line];\n}\n";
  const forbidden: readonly {
    readonly label: string;
    readonly code: string;
    readonly expected: RegExp;
  }[] = [
    {
      label: "any",
      code: "export function splitFields(line: string): any {\n  return [line];\n}\n",
      expected: /any/,
    },
    {
      label: "Bun",
      code: `${validBody}export const runtime = Bun.version;\n`,
      expected: /Bun-only/,
    },
    {
      label: "external import",
      code: `import { readFileSync } from "fs";\n${validBody}export const io = readFileSync;\n`,
      expected: /external import\/require not allowed: fs/,
    },
  ];
  for (const item of forbidden) {
    const outcome = checkCodeSubmission(parseCase, item.code);
    assert.equal(outcome.extracted, true);
    assert.ok(
      outcome.findings.some(
        (entry) =>
          entry.ruleId === "STRICT_TS_ZERO_DEPS" &&
          item.expected.test(entry.detail),
      ),
      `${item.label} must be rejected: ${outcome.findings
        .map((entry) => entry.detail)
        .join("; ")}`,
    );
  }
});

test("gate: code-suite failure yields tsc_pass_rate < 1 and TSC_OR_FORBIDDEN_API", async () => {
  const config = await loadConfigWithModels([
    { model_id: "synthetic/tier1", tier: "tier1" },
  ]);
  const parseCase = byId(generateCodeCases(), "c_code_parse_quotes");
  const model = "synthetic/tier1";
  const results: RunResult[] = [
    makeResult(parseCase, model, mockCodeResponse(parseCase, "strict"), 1),
    makeResult(parseCase, model, mockCodeResponse(parseCase, "heroic"), 2),
  ];
  const report = buildGateReport({
    results,
    cases: [parseCase],
    config,
    runsPerCase: 2,
    runId: FIXED_NOW.toISOString(),
  });
  const modelReport = report.models[0];
  assert.ok(modelReport);
  assert.equal(modelReport.runs, 2);
  assert.equal(modelReport.metrics.pass_rate, 0.5);
  assert.equal(modelReport.metrics.tsc_pass_rate, 0.5);
  assert.ok(modelReport.metrics.tsc_pass_rate < 1);
  assert.ok(
    modelReport.violations.some(
      (violation) =>
        violation.case_id === parseCase.id &&
        violation.rule === "STRICT_TS_ZERO_DEPS",
    ),
  );
  const blocker = report.blockers.find(
    (entry) => entry.code === "TSC_OR_FORBIDDEN_API",
  );
  assert.ok(blocker);
  assert.equal(blocker.case_id, parseCase.id);
  assert.equal(blocker.tier, "tier1");
  assert.equal(report.verdict, "FAIL");
  const codeSummary = report.tier_summaries.find(
    (summary) => summary.tier === "tier1" && summary.suite === "code",
  );
  assert.ok(codeSummary);
  assert.equal(codeSummary.tsc_pass_rate, 0.5);
  assert.equal(codeSummary.gate_passed, false);
});

test("cli: mock --gate over code cases runs offline and reports tsc_pass_rate", async () => {
  const outDir = await tempDir();
  const configPath = path.join(outDir, "gate-config.json");
  try {
    const raw = JSON.parse(await readFile(GATES_PATH, "utf8")) as Record<
      string,
      unknown
    >;
    await writeFile(
      configPath,
      JSON.stringify({
        ...raw,
        models: [{ model_id: "mock:strict", tier: "tier1" }],
      }),
      "utf8",
    );
    const stdout = linesSink();
    const stderr = linesSink();
    const outcome = await withPoisonedFetch(() =>
      runCli(
        [
          "--mock",
          "--gate",
          "--runs-per-case",
          "2",
          "--gate-config",
          configPath,
          "--models",
          "mock:strict",
          "--cases",
          "c_code_parse_quotes,c_code_deltas_immutable,c_code_validate_err",
          "--out",
          outDir,
        ],
        {
          cwd: PACKAGE_DIR,
          env: {},
          stdout: stdout.write,
          stderr: stderr.write,
          fetchImpl: undefined,
          now: () => FIXED_NOW,
        },
      ),
    );
    assert.equal(outcome.exitCode, 0);
    assert.deepEqual(stderr.lines, []);
    assert.equal(outcome.files.length, 3);
    assert.ok(outcome.report !== null);
    assert.equal(outcome.report.results.length, 6);
    assert.equal(outcome.report.plan.plannedRequests, 6);
    assert.ok(outcome.report.audit !== null);
    assert.equal(outcome.report.audit.ruleTotals["CODE_ONLY"], 0);
    assert.equal(
      outcome.report.audit.ruleTotals["STRICT_TS_ZERO_DEPS"],
      0,
    );

    const entries = await readdir(outDir);
    const gateFile = entries.find(
      (name) => name.startsWith("gate-mock-") && name.endsWith(".json"),
    );
    assert.ok(gateFile, "gate report file must exist");
    const gateReport = JSON.parse(
      await readFile(path.join(outDir, gateFile), "utf8"),
    ) as GateReport;
    assert.equal(gateReport.verdict, "PASS");
    assert.deepEqual(gateReport.blockers, []);
    const modelReport = gateReport.models[0];
    assert.ok(modelReport);
    assert.equal(modelReport.model_id, "mock:strict");
    assert.equal(modelReport.runs, 2);
    assert.equal(modelReport.metrics.pass_rate, 1);
    assert.equal(modelReport.metrics.tsc_pass_rate, 1);
    const codeSummary = gateReport.tier_summaries.find(
      (summary) => summary.tier === "tier1" && summary.suite === "code",
    );
    assert.ok(codeSummary);
    assert.equal(codeSummary.tsc_pass_rate, 1);
    assert.equal(codeSummary.gate_passed, true);
    assert.ok(stdout.lines.join("\n").includes("gate verdict: PASS"));
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});
