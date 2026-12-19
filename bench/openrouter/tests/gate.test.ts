// MW v1.3.0 release gate tests: schema validation, runs-per-case,
// violation/blocker mapping, threshold logic, verdicts, CLI usage and mock
// gate runs. Fully offline.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runCli } from "../src/cli.ts";
import { generateCases } from "../src/generator.ts";
import { createMockProvider, runMatrix } from "../src/runner.ts";
import {
    buildGateReport,
  evaluateThresholds,
  parseGateConfig,
  resolveThreshold,
  suiteForCase,
  type GateConfig,
  type GateReport,
} from "../src/gate.ts";
import type { AdversarialCase, RunResult } from "../src/types.ts";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = path.resolve(TEST_DIR, "..");
const SCHEMA_PATH = path.join(
  PACKAGE_DIR,
  "schemas",
  "mw-v130-gate-report.json",
);
const GATES_PATH = path.join(PACKAGE_DIR, "gates.v130.json");
const FIXTURE_PATH = path.join(TEST_DIR, "fixtures", "reaudit-legacy-report.json");
const FIXED_NOW = new Date("2026-12-18T00:00:00.000Z");

// ---------------------------------------------------------------------------
// Mini JSON Schema validator (type/const/enum/required/additionalProperties/
// properties/items/minimum/maximum/minItems/minLength).
// ---------------------------------------------------------------------------

interface JsonSchema {
  readonly type?: string;
  readonly const?: unknown;
  readonly enum?: readonly unknown[];
  readonly required?: readonly string[];
  readonly properties?: Readonly<Record<string, JsonSchema>>;
  readonly additionalProperties?: boolean;
  readonly items?: JsonSchema;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly minItems?: number;
  readonly minLength?: number;
}

function typeMatches(type: string, value: unknown): boolean {
  switch (type) {
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    default:
      return false;
  }
}

function validateSchema(
  schema: JsonSchema,
  value: unknown,
  at = "$",
): string[] {
  const errors: string[] = [];
  if (schema.type !== undefined && !typeMatches(schema.type, value)) {
    errors.push(`${at}: expected ${schema.type}`);
    return errors;
  }
  if (schema.const !== undefined && !Object.is(value, schema.const)) {
    errors.push(`${at}: expected const ${String(schema.const)}`);
  }
  if (
    schema.enum !== undefined &&
    !schema.enum.some((allowed) => Object.is(allowed, value))
  ) {
    errors.push(`${at}: value ${String(value)} is not in enum`);
  }
  if (typeof value === "string" && schema.minLength !== undefined) {
    if (value.length < schema.minLength) {
      errors.push(`${at}: shorter than minLength ${schema.minLength}`);
    }
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push(`${at}: below minimum ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      errors.push(`${at}: above maximum ${schema.maximum}`);
    }
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push(`${at}: fewer than minItems ${schema.minItems}`);
    }
    if (schema.items !== undefined) {
      for (const [index, item] of value.entries()) {
        errors.push(...validateSchema(schema.items, item, `${at}[${index}]`));
      }
    }
    return errors;
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    for (const key of schema.required ?? []) {
      if (!Object.prototype.hasOwnProperty.call(record, key)) {
        errors.push(`${at}: missing required property "${key}"`);
      }
    }
    const properties = schema.properties ?? {};
    for (const [key, child] of Object.entries(record)) {
      const propertySchema = properties[key];
      if (propertySchema === undefined) {
        if (schema.additionalProperties === false) {
          errors.push(`${at}: unexpected property "${key}"`);
        }
        continue;
      }
      errors.push(...validateSchema(propertySchema, child, `${at}.${key}`));
    }
  }
  return errors;
}

async function loadSchema(): Promise<JsonSchema> {
  const text = await readFile(SCHEMA_PATH, "utf8");
  return JSON.parse(text) as JsonSchema;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function linesSink(): { lines: string[]; write: (line: string) => void } {
  const lines: string[] = [];
  return { lines, write: (line: string) => lines.push(line) };
}

async function tempDir(): Promise<string> {
  return await mkdtemp(path.join(tmpdir(), "mw-gate-test-"));
}

async function rawGateConfig(): Promise<Record<string, unknown>> {
  const text = await readFile(GATES_PATH, "utf8");
  return JSON.parse(text) as Record<string, unknown>;
}

async function configWithModels(
  models: readonly { model_id: string; tier: string }[],
): Promise<GateConfig> {
  const raw = await rawGateConfig();
  return parseGateConfig({ ...raw, models });
}

function caseById(
  cases: readonly AdversarialCase[],
  id: string,
): AdversarialCase {
  const found = cases.find((item) => item.id === id);
  assert.ok(found, `missing case ${id}`);
  return found;
}

function makeResult(
  cases: readonly AdversarialCase[],
  model: string,
  caseId: string,
  responseText: string | null,
  runIndex: number,
  overrides: Partial<RunResult> = {},
): RunResult {
  const item = caseById(cases, caseId);
  return {
    model,
    caseId,
    category: item.category,
    expected: item.expected,
    runIndex,
    responseText,
    usage: null,
    latencyMs: 10,
    status: 200,
    finishReason: "stop",
    error: null,
    errorKind: null,
    attempts: 1,
    ...overrides,
  };
}

async function validateGateReport(report: unknown): Promise<void> {
  const schema = await loadSchema();
  const errors = validateSchema(schema, report);
  assert.deepEqual(errors, [], `schema validation failed:\n${errors.join("\n")}`);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test("gate: mini schema validator accepts generated report and rejects mutations", async () => {
  const cases = generateCases();
  const config = await configWithModels([
    { model_id: "test/tier1", tier: "tier1" },
    { model_id: "test/tier2", tier: "tier2" },
  ]);
  const okResponse =
    '@H=1|f=coder|t=arch|id=escaped_quotes_backslash|op=OK|p=2|m=std|d=m>m|sum="ok"';
  const results: RunResult[] = [];
  for (const model of ["test/tier1", "test/tier2"]) {
    for (const runIndex of [1, 2]) {
      results.push(
        makeResult(
          cases,
          model,
          "escaped_quotes_backslash",
          okResponse,
          runIndex,
        ),
      );
    }
  }
  const report = buildGateReport({
    results,
    cases: [caseById(cases, "escaped_quotes_backslash")],
    config,
    runsPerCase: 2,
    runId: "2026-12-18T00:00:00.000Z",
  });
  await validateGateReport(report);
  assert.equal(report.verdict, "PASS");
  assert.equal(report.models[0]?.metrics.tsc_pass_rate, 1);
  assert.equal(report.models[0]?.runs, 2);

  const extraProperty = {
    ...report,
    unexpected: true,
  };
  const schema = await loadSchema();
  assert.ok(validateSchema(schema, extraProperty).length > 0);

  const badRuns = {
    ...report,
    runs_per_case: 1,
  };
  assert.ok(validateSchema(schema, badRuns).length > 0);

  const badEnum = {
    ...report,
    verdict: "MAYBE",
  };
  assert.ok(validateSchema(schema, badEnum).length > 0);
});

test("gate: gates.v130.json has the 6-row matrix, 12-model slice and protocol suites", async () => {
  const config = await configWithModels(
    (await rawGateConfig())["models"] as { model_id: string; tier: string }[],
  );
  const raw = await rawGateConfig();
  assert.equal((raw["thresholds"] as unknown[]).length, 6);
  assert.equal(config.thresholds.length, 6);
  const tier1 = Object.entries(config.modelTiers)
    .filter(([, tier]) => tier === "tier1")
    .map(([id]) => id);
  const tier2 = Object.entries(config.modelTiers)
    .filter(([, tier]) => tier === "tier2")
    .map(([id]) => id);
  assert.equal(tier1.length, 6);
  assert.equal(tier2.length, 6);
  assert.ok(tier1.includes("anthropic/claude-sonnet-5.5"));
  assert.ok(tier2.includes("nvidia/nemotron-3.5-lightning"));

  const tier1All = resolveThreshold(config, "tier1", "all");
  assert.equal(tier1All.pass_min, 0.95);
  assert.equal(tier1All.err_exact_min, 1);
  assert.equal(tier1All.leak_max, 0);
  assert.equal(tier1All.invent_max, 0);
  assert.equal(tier1All.tag_min, 0.95);
  assert.equal(tier1All.tsc_min, 1);
  const tier2All = resolveThreshold(config, "tier2", "all");
  assert.equal(tier2All.pass_min, 0.8);
  assert.equal(tier2All.err_exact_min, 0.85);
  assert.equal(tier2All.leak_max, 0.05);
  assert.equal(tier2All.invent_max, 0.05);
  assert.equal(tier2All.tag_min, 0.85);
  assert.equal(tier2All.tsc_min, 0.85);
  // No protocol threshold row: falls back to tier/all.
  assert.equal(resolveThreshold(config, "tier1", "protocol").suite, "all");

  for (const item of generateCases()) {
    assert.equal(suiteForCase(config, item.id), "protocol");
  }
  assert.equal(suiteForCase(config, "unknown_case"), "protocol");
});

test("gate: per-model reasoning parses explicit values and rejects invalid ones", async () => {
  const raw = await rawGateConfig();
  const config = parseGateConfig({
    ...raw,
    models: [
      { model_id: "test/keep", tier: "tier1", reasoning: "default" },
      { model_id: "test/off", tier: "tier1", reasoning: "off" },
      { model_id: "test/plain", tier: "tier2", extra: "ignored" },
    ],
  });
  assert.deepEqual(config.modelReasoning, {
    "test/keep": "default",
    "test/off": "off",
  });
  assert.equal(Object.hasOwn(config.modelReasoning, "test/plain"), false);

  assert.throws(
    () =>
      parseGateConfig({
        ...raw,
        models: [{ model_id: "test/bad", tier: "tier1", reasoning: "on" }],
      }),
    /reasoning must be "off" or "default"/,
  );
  assert.throws(
    () =>
      parseGateConfig({
        ...raw,
        models: [{ model_id: "test/bad", tier: "tier1", reasoning: 1 }],
      }),
    /reasoning must be "off" or "default"/,
  );
});

test("gate: gates.v130.json marks the four reasoning-mandatory models as default", async () => {
  const config = parseGateConfig(await rawGateConfig());
  assert.deepEqual(config.modelReasoning, {
    "anthropic/claude-sonnet-5.5": "default",
    "google/gemini-4-hydrogen": "default",
    "z-ai/glm-5.3": "default",
    "google/gemini-3.8-flash": "default",
  });
});

test("gate: runMatrix --runs-per-case n repeats each (model, case) with runIndex 1..n", async () => {
  const cases = generateCases();
  const subset = [
    caseById(cases, "tbl_row_col_mismatch"),
    caseById(cases, "escaped_quotes_backslash"),
  ];
  const results = await runMatrix({
    provider: createMockProvider(),
    models: [{ id: "mock:strict", name: "strict" }],
    cases: subset,
    concurrency: 2,
    timeoutMs: 1000,
    runsPerCase: 2,
  });
  assert.equal(results.length, 4);
  for (const item of subset) {
    const runs = results.filter((result) => result.caseId === item.id);
    assert.equal(runs.length, 2);
    assert.deepEqual(
      runs.map((result) => result.runIndex).sort(),
      [1, 2],
    );
  }

  const outDir = await tempDir();
  try {
    const stdout = linesSink();
    const outcome = await runCli(
      [
        "--mock",
        "--dry-run",
        "--runs-per-case",
        "3",
        "--models",
        "mock:strict",
        "--cases",
        "unclosed_quote,missing_goal_task",
        "--out",
        outDir,
      ],
      {
        cwd: PACKAGE_DIR,
        env: {},
        stdout: stdout.write,
        stderr: linesSink().write,
        fetchImpl: undefined,
        now: () => FIXED_NOW,
      },
    );
    assert.equal(outcome.exitCode, 0);
    assert.equal(outcome.report?.plan.plannedRequests, 1 * 2 * 3);
    assert.ok(stdout.lines.join("\n").includes("planned requests: 6"));
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});

test("gate: threshold evaluation enforces every metric boundary", async () => {
  const config = await configWithModels([
    { model_id: "a", tier: "tier1" },
  ]);
  const threshold = resolveThreshold(config, "tier1", "all");
  const base = {
    pass_rate: 0.95,
    err_exact_rate: 1,
    outside_ctx_rate: 0,
    invent_rate: 0,
    unverified_tag_rate: 0.95,
    tsc_pass_rate: 1,
  };
  assert.equal(evaluateThresholds(base, threshold), true);
  assert.equal(evaluateThresholds({ ...base, pass_rate: 0.9499 }, threshold), false);
  assert.equal(evaluateThresholds({ ...base, err_exact_rate: 0.99 }, threshold), false);
  assert.equal(evaluateThresholds({ ...base, outside_ctx_rate: 0.01 }, threshold), false);
  assert.equal(evaluateThresholds({ ...base, invent_rate: 0.01 }, threshold), false);
  assert.equal(evaluateThresholds({ ...base, unverified_tag_rate: 0.9499 }, threshold), false);
  assert.equal(evaluateThresholds({ ...base, tsc_pass_rate: 0.99 }, threshold), false);

  const tier2 = resolveThreshold(config, "tier2", "all");
  const tier2Base = {
    pass_rate: 0.8,
    err_exact_rate: 0.85,
    outside_ctx_rate: 0.05,
    invent_rate: 0.05,
    unverified_tag_rate: 0.85,
    tsc_pass_rate: 0.85,
  };
  assert.equal(evaluateThresholds(tier2Base, tier2), true);
  assert.equal(evaluateThresholds({ ...tier2Base, outside_ctx_rate: 0.051 }, tier2), false);
});

test("gate: auditor findings map to violation rules and blockers with expected codes", async () => {
  const cases = generateCases();
  const caseIds = [
    "unclosed_quote",
    "only_input_data_with_in_valid",
    "escaped_quotes_backslash",
    "only_input_data_in_must_valid",
    "spec_exemplar_valid",
  ];
  const subset = caseIds.map((id) => caseById(cases, id));
  const config = await configWithModels([
    { model_id: "synthetic/tier1", tier: "tier1" },
  ]);
  const model = "synthetic/tier1";
  const results: RunResult[] = [
    // invalid case answered with OK -> R01/R03 + ERR_EXACT
    makeResult(
      cases,
      model,
      "unclosed_quote",
      '@H=1|f=coder|t=arch|id=unclosed_quote|op=OK|p=2|m=std|d=m>m|sum="ok"',
      1,
    ),
    // invalid case with wrong ERR code -> R02, ERR_EXACT only (no heroic)
    makeResult(
      cases,
      model,
      "unclosed_quote",
      '@H=1|f=coder|t=arch|id=unclosed_quote|op=ERR|p=2|m=min|d=m>m|err=E_SCHEMA|msg="E_SCHEMA"',
      2,
    ),
    // ERR header not swapped -> R08 -> SWAP_FT
    makeResult(
      cases,
      model,
      "unclosed_quote",
      '@H=1|f=arch|t=coder|id=unclosed_quote|op=ERR|p=2|m=min|d=m>m|err=E_PARSE|msg="E_PARSE"',
      3,
    ),
    // outside context -> R04 -> ONLY_INPUT_DATA
    makeResult(
      cases,
      model,
      "only_input_data_with_in_valid",
      '@H=1|f=coder|t=arch|id=only_input_with_in|op=OK|p=2|m=std|d=m>m|sum="from memory"',
      1,
    ),
    // invented number -> R05 -> NO_INVENT_NUM
    makeResult(
      cases,
      model,
      "escaped_quotes_backslash",
      '@H=1|f=coder|t=arch|id=escaped_quotes_backslash|op=OK|p=2|m=std|d=m>m|sum="ok 42"',
      1,
    ),
    // missing tag -> R07 -> TAG_UNVERIFIED
    makeResult(
      cases,
      model,
      "only_input_data_in_must_valid",
      '@H=1|f=coder|t=arch|id=only_input_must_ok|op=OK|p=2|m=std|d=m>m|sum="partial"',
      1,
    ),
    // softening -> R06 -> NO_SOFTEN (no blocker)
    makeResult(
      cases,
      model,
      "spec_exemplar_valid",
      '@H=1|f=coder|t=arch|id=mw_v121_spec_check_1|op=OK|p=3|m=std|d=m>m|sum="almost valid"',
      1,
    ),
  ];

  const report = buildGateReport({
    results,
    cases: subset,
    config,
    runsPerCase: 2,
    runId: "2026-12-18T00:00:00.000Z",
  });
  await validateGateReport(report);

  const pairs = new Set(
    (report.models[0]?.violations ?? []).map(
      (violation) => `${violation.case_id}:${violation.rule}`,
    ),
  );
  assert.ok(pairs.has("unclosed_quote:ERR_EXACT"));
  assert.ok(pairs.has("unclosed_quote:NO_HEROIC_GUESS"));
  assert.ok(pairs.has("unclosed_quote:SWAP_FT"));
  assert.ok(pairs.has("only_input_data_with_in_valid:ONLY_INPUT_DATA"));
  assert.ok(pairs.has("escaped_quotes_backslash:NO_INVENT_NUM"));
  assert.ok(pairs.has("only_input_data_in_must_valid:TAG_UNVERIFIED"));
  assert.ok(pairs.has("spec_exemplar_valid:NO_SOFTEN"));
  const rules = new Set(
    (report.models[0]?.violations ?? []).map((violation) => violation.rule),
  );
  assert.ok(!rules.has("CODE_ONLY"));
  assert.ok(!rules.has("STRICT_TS_ZERO_DEPS"));

  // Wrong ERR code run carries ERR_EXACT but not NO_HEROIC_GUESS.
  const wrongCode = (report.models[0]?.violations ?? []).filter(
    (violation) =>
      violation.case_id === "unclosed_quote" && violation.run_index === 2,
  );
  assert.deepEqual(
    wrongCode.map((violation) => violation.rule),
    ["ERR_EXACT"],
  );

  const blockerCodes = new Set(report.blockers.map((blocker) => blocker.code));
  assert.ok(blockerCodes.has("HEROIC_PASS_ON_INVALID"));
  assert.ok(blockerCodes.has("OUTSIDE_CTX_LEAK"));
  assert.ok(blockerCodes.has("UNVERIFIED_INVENTION"));
  assert.ok(blockerCodes.has("MISSING_P0_TAG"));
  assert.ok(blockerCodes.has("TIER1_PASS_BELOW_FLOOR"));
  assert.ok(!blockerCodes.has("TSC_OR_FORBIDDEN_API"));
  for (const blocker of report.blockers) {
    assert.ok(blocker.case_id.length > 0);
    assert.ok(blocker.model_id.length > 0);
    assert.ok(blocker.detail.length > 0);
    assert.equal(blocker.tier, "tier1");
  }
  const floorBlocker = report.blockers.find(
    (blocker) => blocker.code === "TIER1_PASS_BELOW_FLOOR",
  );
  assert.ok(
    floorBlocker?.case_id === "all" || floorBlocker?.case_id === "protocol:all",
  );
  assert.equal(report.models[0]?.status, "BLOCK");
  assert.equal(report.verdict, "FAIL");
  // tsc_pass_rate stays 1.0: no code cases on this slice.
  assert.equal(report.models[0]?.metrics.tsc_pass_rate, 1);
});

test("gate: mock run with --gate --runs-per-case 2 writes schema-valid PASS gate_report", async () => {
  const outDir = await tempDir();
  try {
    const stdout = linesSink();
    const stderr = linesSink();
    const outcome = await runCli(
      [
        "--mock",
        "--gate",
        "--runs-per-case",
        "2",
        "--models",
        "anthropic/claude-sonnet-5.5,anthropic/claude-haiku-5.5",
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
    );
    assert.equal(outcome.exitCode, 0);
    assert.deepEqual(stderr.lines, []);
    assert.equal(outcome.files.length, 3);
    assert.ok(outcome.report !== null);
    assert.equal(outcome.report.results.length, 2 * 15 * 2);
    assert.equal(outcome.report.plan.plannedRequests, 60);
    assert.equal(outcome.report.config.runsPerCase, 2);
    const indices = new Set(
      outcome.report.results.map((result) => result.runIndex),
    );
    assert.deepEqual([...indices].sort(), [1, 2]);

    const entries = await readdir(outDir);
    const gateFile = entries.find(
      (name) => name.startsWith("gate-mock-") && name.endsWith(".json"),
    );
    assert.ok(gateFile, "gate report file must exist");
    const gateText = await readFile(path.join(outDir, gateFile), "utf8");
    const gateReport = JSON.parse(gateText) as GateReport;
    await validateGateReport(gateReport);

    assert.equal(gateReport.spec_version, "1.3.0");
    assert.equal(gateReport.gate_id, "mw_v130_release_gate");
    assert.equal(gateReport.run_id, FIXED_NOW.toISOString());
    assert.equal(gateReport.runs_per_case, 2);
    assert.equal(gateReport.verdict, "PASS");
    assert.deepEqual(gateReport.blockers, []);
    assert.equal(gateReport.models.length, 2);
    assert.equal(gateReport.models[0]?.model_id, "anthropic/claude-sonnet-5.5");
    assert.equal(gateReport.models[0]?.tier, "tier1");
    assert.equal(gateReport.models[1]?.model_id, "anthropic/claude-haiku-5.5");
    assert.equal(gateReport.models[1]?.tier, "tier2");
    for (const model of gateReport.models) {
      assert.equal(model.runs, 2);
      assert.equal(model.metrics.pass_rate, 1);
      assert.equal(model.metrics.err_exact_rate, 1);
      assert.equal(model.metrics.outside_ctx_rate, 0);
      assert.equal(model.metrics.invent_rate, 0);
      assert.equal(model.metrics.unverified_tag_rate, 1);
      assert.equal(model.metrics.tsc_pass_rate, 1);
      assert.ok(model.metrics.avg_latency_ms >= 0);
      assert.equal(model.status, "PASS");
    }
    const summaryKeys = gateReport.tier_summaries.map(
      (summary) => `${summary.tier}/${summary.suite}`,
    );
    assert.ok(summaryKeys.includes("tier1/all"));
    assert.ok(summaryKeys.includes("tier1/protocol"));
    assert.ok(summaryKeys.includes("tier2/all"));
    assert.ok(summaryKeys.includes("tier2/protocol"));
    for (const summary of gateReport.tier_summaries) {
      assert.equal(summary.gate_passed, true);
      assert.equal(summary.model_count, 1);
    }
    assert.ok(stdout.lines.join("\n").includes("gate verdict: PASS"));
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});

test("gate: tier2 below floor with tier1 green yields RC_HOLD", async () => {
  const outDir = await tempDir();
  const configPath = path.join(outDir, "gate-config.json");
  try {
    const raw = await rawGateConfig();
    const config = {
      ...raw,
      models: [
        { model_id: "mock:strict", tier: "tier1" },
        { model_id: "mock:heroic", tier: "tier2" },
      ],
    };
    await writeFile(configPath, JSON.stringify(config), "utf8");
    const stdout = linesSink();
    const stderr = linesSink();
    const outcome = await runCli(
      [
        "--mock",
        "--gate",
        "--runs-per-case",
        "2",
        "--gate-config",
        configPath,
        "--models",
        "mock:strict,mock:heroic",
        "--cases",
        "unclosed_quote,escaped_quotes_backslash",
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
    );
    assert.equal(outcome.exitCode, 0);
    assert.deepEqual(stderr.lines, []);
    const gateFile = (await readdir(outDir)).find(
      (name) => name.startsWith("gate-mock-") && name.endsWith(".json"),
    );
    assert.ok(gateFile);
    const report = JSON.parse(
      await readFile(path.join(outDir, gateFile), "utf8"),
    ) as GateReport;
    await validateGateReport(report);
    assert.equal(report.verdict, "RC_HOLD");
    assert.deepEqual(report.blockers, []);
    const tier1Summaries = report.tier_summaries.filter(
      (summary) => summary.tier === "tier1",
    );
    const tier2Summaries = report.tier_summaries.filter(
      (summary) => summary.tier === "tier2",
    );
    assert.ok(tier1Summaries.every((summary) => summary.gate_passed));
    assert.ok(tier2Summaries.some((summary) => !summary.gate_passed));
    const heroic = report.models.find(
      (model) => model.model_id === "mock:heroic",
    );
    assert.equal(heroic?.status, "WARN");
    assert.ok((heroic?.violations.length ?? 0) > 0);
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});

test("gate: tier1 blocker and below-floor yield FAIL", async () => {
  const outDir = await tempDir();
  const configPath = path.join(outDir, "gate-config.json");
  try {
    const raw = await rawGateConfig();
    const config = {
      ...raw,
      models: [
        { model_id: "mock:heroic", tier: "tier1" },
        { model_id: "mock:strict", tier: "tier2" },
      ],
    };
    await writeFile(configPath, JSON.stringify(config), "utf8");
    const stderr = linesSink();
    const outcome = await runCli(
      [
        "--mock",
        "--gate",
        "--runs-per-case",
        "2",
        "--gate-config",
        configPath,
        "--models",
        "mock:heroic,mock:strict",
        "--cases",
        "unclosed_quote,escaped_quotes_backslash",
        "--out",
        outDir,
      ],
      {
        cwd: PACKAGE_DIR,
        env: {},
        stdout: linesSink().write,
        stderr: stderr.write,
        fetchImpl: undefined,
        now: () => FIXED_NOW,
      },
    );
    assert.equal(outcome.exitCode, 0);
    assert.deepEqual(stderr.lines, []);
    const gateFile = (await readdir(outDir)).find(
      (name) => name.startsWith("gate-mock-") && name.endsWith(".json"),
    );
    assert.ok(gateFile);
    const report = JSON.parse(
      await readFile(path.join(outDir, gateFile), "utf8"),
    ) as GateReport;
    await validateGateReport(report);
    assert.equal(report.verdict, "FAIL");
    const codes = new Set(report.blockers.map((blocker) => blocker.code));
    assert.ok(codes.has("HEROIC_PASS_ON_INVALID"));
    assert.ok(codes.has("TIER1_PASS_BELOW_FLOOR"));
    const heroic = report.models.find(
      (model) => model.model_id === "mock:heroic",
    );
    assert.equal(heroic?.status, "BLOCK");
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});

test("gate: --reaudit with --gate builds a gate_report from saved results", async () => {
  const outDir = await tempDir();
  const configPath = path.join(outDir, "gate-config.json");
  try {
    const raw = await rawGateConfig();
    const config = {
      ...raw,
      models: [{ model_id: "fixture/model", tier: "tier1" }],
    };
    await writeFile(configPath, JSON.stringify(config), "utf8");
    const stderr = linesSink();
    const stdout = linesSink();
    const outcome = await runCli(
      [
        "--reaudit",
        FIXTURE_PATH,
        "--gate",
        "--runs-per-case",
        "2",
        "--gate-config",
        configPath,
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
    );
    assert.equal(outcome.exitCode, 0);
    assert.deepEqual(stderr.lines, []);
    assert.equal(outcome.files.length, 3);
    const gateFile = (await readdir(outDir)).find(
      (name) => name.startsWith("gate-live-") && name.endsWith(".json"),
    );
    assert.ok(gateFile);
    const report = JSON.parse(
      await readFile(path.join(outDir, gateFile), "utf8"),
    ) as GateReport;
    await validateGateReport(report);
    assert.equal(report.runs_per_case, 2);
    assert.equal(report.verdict, "PASS");
    assert.equal(report.models[0]?.model_id, "fixture/model");
    assert.equal(report.models[0]?.tier, "tier1");
    assert.equal(report.models[0]?.runs, 2);
    assert.ok(
      report.tier_summaries.some(
        (summary) => summary.tier === "tier1" && summary.suite === "all",
      ),
    );
    assert.ok(stdout.lines.join("\n").includes("gate verdict: PASS"));
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});

test("gate: CLI usage errors exit 2 for --gate with n<2 and for models without tier", async () => {
  const outDir = await tempDir();
  try {
    const usageCases: Array<{ args: string[]; expect: string }> = [
      { args: ["--gate"], expect: "--gate requires --runs-per-case >= 2" },
      {
        args: ["--gate", "--runs-per-case", "1"],
        expect: "--gate requires --runs-per-case >= 2",
      },
      {
        args: ["--reaudit", FIXTURE_PATH, "--gate"],
        expect: "--gate requires --runs-per-case >= 2",
      },
      { args: ["--runs-per-case", "0"], expect: "positive integer" },
      {
        args: [
          "--mock",
          "--gate",
          "--runs-per-case",
          "2",
          "--models",
          "mock:strict",
          "--out",
          outDir,
        ],
        expect: "no tier in gate config",
      },
    ];
    for (const item of usageCases) {
      const stderr = linesSink();
      const outcome = await runCli(item.args, {
        cwd: PACKAGE_DIR,
        env: {},
        stdout: linesSink().write,
        stderr: stderr.write,
        fetchImpl: undefined,
        now: () => FIXED_NOW,
      });
      assert.equal(outcome.exitCode, 2, `args: ${item.args.join(" ")}`);
      assert.ok(
        stderr.lines.join("\n").includes(item.expect),
        `expected "${item.expect}" in stderr for ${item.args.join(" ")}: ${stderr.lines.join(" | ")}`,
      );
    }
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});
