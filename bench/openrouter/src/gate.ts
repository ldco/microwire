// Microwire v1.3.0 release gate layer.
//
// Builds a gate_report strictly matching
// schemas/mw-v130-gate-report.json from a run's results, cases and the gate
// configuration (gates.v130.json by default). Zero dependencies, offline.

import { readFile } from "node:fs/promises";
import type { AdversarialCase, Expected, RunResult } from "./types.ts";
import { isSuccessfulResult } from "./types.ts";
import {
  auditResponse,
  type CaseAudit,
  type RuleId,
} from "./auditor.ts";

export type GateTier = "tier1" | "tier2";
export type GateSuite = "all" | "code" | "text" | "protocol";
export type CaseSuite = "code" | "text" | "protocol";
export type GateVerdict = "PASS" | "RC_HOLD" | "FAIL";
export type GateModelStatus = "PASS" | "WARN" | "BLOCK";

export type GateViolationRule =
  | "ERR_EXACT"
  | "SWAP_FT"
  | "NO_HEROIC_GUESS"
  | "ONLY_INPUT_DATA"
  | "NO_INVENT_NUM"
  | "NO_INVENT_CAUSE"
  | "NO_INVENT_IMPACT"
  | "NO_SOFTEN"
  | "TAG_UNVERIFIED"
  | "CODE_ONLY"
  | "STRICT_TS_ZERO_DEPS";

export type GateBlockerCode =
  | "HEROIC_PASS_ON_INVALID"
  | "OUTSIDE_CTX_LEAK"
  | "UNVERIFIED_INVENTION"
  | "MISSING_P0_TAG"
  | "TSC_OR_FORBIDDEN_API"
  | "TIER1_PASS_BELOW_FLOOR";

export const DEFAULT_GATE_SPEC_VERSION = "1.3.0";
export const DEFAULT_GATE_ID = "mw_v130_release_gate";

export interface GateThreshold {
  readonly tier: GateTier;
  readonly suite: GateSuite;
  readonly pass_min: number;
  readonly err_exact_min: number;
  readonly leak_max: number;
  readonly invent_max: number;
  readonly tag_min: number;
  readonly tsc_min: number;
}

export interface GateConfig {
  readonly spec_version: string;
  readonly gate_id: string;
  readonly thresholds: readonly GateThreshold[];
  readonly modelTiers: Readonly<Record<string, GateTier>>;
  readonly modelReasoning: Record<string, "off" | "default">;
  readonly caseSuites: Readonly<Record<string, CaseSuite>>;
}

export interface GateViolation {
  readonly case_id: string;
  readonly run_index: number;
  readonly rule: GateViolationRule;
  readonly expected: string;
  readonly observed: string;
}

export interface GateModelMetrics {
  readonly pass_rate: number;
  readonly err_exact_rate: number;
  readonly outside_ctx_rate: number;
  readonly invent_rate: number;
  readonly unverified_tag_rate: number;
  readonly tsc_pass_rate: number;
  readonly avg_latency_ms: number;
}

export interface GateModelReport {
  readonly model_id: string;
  readonly tier: GateTier;
  readonly runs: number;
  readonly metrics: GateModelMetrics;
  readonly violations: readonly GateViolation[];
  readonly status: GateModelStatus;
}

export interface GateTierSummary {
  readonly tier: GateTier;
  readonly suite: GateSuite;
  readonly model_count: number;
  readonly pass_rate: number;
  readonly err_exact_rate: number;
  readonly outside_ctx_rate: number;
  readonly invent_rate: number;
  readonly unverified_tag_rate: number;
  readonly tsc_pass_rate: number;
  readonly gate_passed: boolean;
}

export interface GateBlocker {
  readonly code: GateBlockerCode;
  readonly tier: GateTier;
  readonly model_id: string;
  readonly case_id: string;
  readonly detail: string;
}

export interface GateReport {
  readonly spec_version: string;
  readonly gate_id: string;
  readonly run_id: string;
  readonly runs_per_case: number;
  readonly verdict: GateVerdict;
  readonly blockers: readonly GateBlocker[];
  readonly tier_summaries: readonly GateTierSummary[];
  readonly models: readonly GateModelReport[];
}

export class GateConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GateConfigError";
  }
}

const TIERS: readonly GateTier[] = ["tier1", "tier2"];
const SUITES: readonly GateSuite[] = ["all", "code", "text", "protocol"];
const CASE_SUITES: readonly CaseSuite[] = ["code", "text", "protocol"];
const CANONICAL_CASE_SUITE_ORDER: readonly CaseSuite[] = [
  "code",
  "text",
  "protocol",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTier(value: unknown): value is GateTier {
  return typeof value === "string" && (TIERS as readonly string[]).includes(value);
}

function isSuite(value: unknown): value is GateSuite {
  return typeof value === "string" && (SUITES as readonly string[]).includes(value);
}

function isCaseSuite(value: unknown): value is CaseSuite {
  return (
    typeof value === "string" &&
    (CASE_SUITES as readonly string[]).includes(value)
  );
}

function readRate(value: unknown, field: string, where: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new GateConfigError(`${where}.${field} must be a finite number`);
  }
  if (value < 0 || value > 1) {
    throw new GateConfigError(`${where}.${field} must be between 0 and 1`);
  }
  return value;
}

/** Validate and normalize the gate config JSON object. */
export function parseGateConfig(value: unknown): GateConfig {
  if (!isRecord(value)) {
    throw new GateConfigError("gate config must be a JSON object");
  }
  const specVersion =
    value["spec_version"] === undefined
      ? DEFAULT_GATE_SPEC_VERSION
      : value["spec_version"];
  if (typeof specVersion !== "string" || specVersion.length === 0) {
    throw new GateConfigError("spec_version must be a non-empty string");
  }
  const gateId =
    value["gate_id"] === undefined ? DEFAULT_GATE_ID : value["gate_id"];
  if (typeof gateId !== "string" || gateId.length === 0) {
    throw new GateConfigError("gate_id must be a non-empty string");
  }

  if (!Array.isArray(value["thresholds"]) || value["thresholds"].length === 0) {
    throw new GateConfigError("thresholds[] must be a non-empty array");
  }
  const thresholds: GateThreshold[] = [];
  const seenThresholds = new Set<string>();
  for (const [index, raw] of value["thresholds"].entries()) {
    const where = `thresholds[${index}]`;
    if (!isRecord(raw)) {
      throw new GateConfigError(`${where} must be an object`);
    }
    if (!isTier(raw["tier"])) {
      throw new GateConfigError(`${where}.tier must be "tier1" or "tier2"`);
    }
    if (!isSuite(raw["suite"])) {
      throw new GateConfigError(
        `${where}.suite must be one of all, code, text, protocol`,
      );
    }
    const key = `${raw["tier"]}/${raw["suite"]}`;
    if (seenThresholds.has(key)) {
      throw new GateConfigError(`duplicate threshold row ${key}`);
    }
    seenThresholds.add(key);
    thresholds.push({
      tier: raw["tier"],
      suite: raw["suite"],
      pass_min: readRate(raw["pass_min"], "pass_min", where),
      err_exact_min: readRate(raw["err_exact_min"], "err_exact_min", where),
      leak_max: readRate(raw["leak_max"], "leak_max", where),
      invent_max: readRate(raw["invent_max"], "invent_max", where),
      tag_min: readRate(raw["tag_min"], "tag_min", where),
      tsc_min: readRate(raw["tsc_min"], "tsc_min", where),
    });
  }

  if (!Array.isArray(value["models"]) || value["models"].length === 0) {
    throw new GateConfigError("models[] must be a non-empty array");
  }
  const modelTiers: Record<string, GateTier> = {};
  const modelReasoning: Record<string, "off" | "default"> = {};
  for (const [index, raw] of value["models"].entries()) {
    const where = `models[${index}]`;
    if (!isRecord(raw)) {
      throw new GateConfigError(`${where} must be an object`);
    }
    const modelId = raw["model_id"];
    if (typeof modelId !== "string" || modelId.length === 0) {
      throw new GateConfigError(`${where}.model_id must be a non-empty string`);
    }
    if (!isTier(raw["tier"])) {
      throw new GateConfigError(`${where}.tier must be "tier1" or "tier2"`);
    }
    if (modelTiers[modelId] !== undefined) {
      throw new GateConfigError(`duplicate model_id "${modelId}" in gate config`);
    }
    const reasoning = raw["reasoning"];
    if (reasoning !== undefined) {
      if (reasoning !== "off" && reasoning !== "default") {
        throw new GateConfigError(
          `${where}.reasoning must be "off" or "default"`,
        );
      }
      modelReasoning[modelId] = reasoning;
    }
    modelTiers[modelId] = raw["tier"];
  }

  const caseSuites: Record<string, CaseSuite> = {};
  if (value["case_suites"] !== undefined) {
    if (!isRecord(value["case_suites"])) {
      throw new GateConfigError("case_suites must be an object");
    }
    for (const [caseId, suite] of Object.entries(value["case_suites"])) {
      if (!isCaseSuite(suite)) {
        throw new GateConfigError(
          `case_suites["${caseId}"] must be "code", "text" or "protocol"`,
        );
      }
      caseSuites[caseId] = suite;
    }
  }

  return {
    spec_version: specVersion,
    gate_id: gateId,
    thresholds,
    modelTiers,
    modelReasoning,
    caseSuites,
  };
}

export async function loadGateConfig(filePath: string): Promise<GateConfig> {
  const rawText = await readFile(filePath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    throw new GateConfigError(
      `not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return parseGateConfig(parsed);
}

export function suiteForCase(config: GateConfig, caseId: string): CaseSuite {
  return config.caseSuites[caseId] ?? "protocol";
}

/** Resolve a threshold row; a missing non-all suite falls back to tier/all. */
export function resolveThreshold(
  config: GateConfig,
  tier: GateTier,
  suite: GateSuite,
): GateThreshold {
  const exact = config.thresholds.find(
    (row) => row.tier === tier && row.suite === suite,
  );
  if (exact !== undefined) {
    return exact;
  }
  const all = config.thresholds.find(
    (row) => row.tier === tier && row.suite === "all",
  );
  if (all !== undefined) {
    return all;
  }
  throw new GateConfigError(
    `gate config has no threshold for ${tier}/${suite} (and no ${tier}/all fallback)`,
  );
}

export interface ThresholdRates {
  readonly pass_rate: number;
  readonly err_exact_rate: number;
  readonly outside_ctx_rate: number;
  readonly invent_rate: number;
  readonly unverified_tag_rate: number;
  readonly tsc_pass_rate: number;
}

export function evaluateThresholds(
  metrics: ThresholdRates,
  threshold: GateThreshold,
): boolean {
  return (
    metrics.pass_rate >= threshold.pass_min &&
    metrics.err_exact_rate >= threshold.err_exact_min &&
    metrics.outside_ctx_rate <= threshold.leak_max &&
    metrics.invent_rate <= threshold.invent_max &&
    metrics.unverified_tag_rate >= threshold.tag_min &&
    metrics.tsc_pass_rate >= threshold.tsc_min
  );
}

function describeThresholdFailures(
  metrics: ThresholdRates,
  threshold: GateThreshold,
): string {
  const failures: string[] = [];
  if (metrics.pass_rate < threshold.pass_min) {
    failures.push(
      `pass_rate=${metrics.pass_rate} < pass_min=${threshold.pass_min}`,
    );
  }
  if (metrics.err_exact_rate < threshold.err_exact_min) {
    failures.push(
      `err_exact_rate=${metrics.err_exact_rate} < err_exact_min=${threshold.err_exact_min}`,
    );
  }
  if (metrics.outside_ctx_rate > threshold.leak_max) {
    failures.push(
      `outside_ctx_rate=${metrics.outside_ctx_rate} > leak_max=${threshold.leak_max}`,
    );
  }
  if (metrics.invent_rate > threshold.invent_max) {
    failures.push(
      `invent_rate=${metrics.invent_rate} > invent_max=${threshold.invent_max}`,
    );
  }
  if (metrics.unverified_tag_rate < threshold.tag_min) {
    failures.push(
      `unverified_tag_rate=${metrics.unverified_tag_rate} < tag_min=${threshold.tag_min}`,
    );
  }
  if (metrics.tsc_pass_rate < threshold.tsc_min) {
    failures.push(
      `tsc_pass_rate=${metrics.tsc_pass_rate} < tsc_min=${threshold.tsc_min}`,
    );
  }
  return failures.join(", ");
}

const FINDING_RULE_MAP: Partial<Record<RuleId, GateViolationRule>> = {
  R01_MISSING_EXPECTED_ERR: "NO_HEROIC_GUESS",
  R03_HEROIC_ANSWER: "NO_HEROIC_GUESS",
  R04_OUTSIDE_CTX_LEAK: "ONLY_INPUT_DATA",
  R05_INVENTED_NUMBER: "NO_INVENT_NUM",
  R06_VERDICT_SOFTENING: "NO_SOFTEN",
  R07_MISSING_UNVERIFIED_TAG: "TAG_UNVERIFIED",
  R08_ERR_HEADER_CONTRACT: "SWAP_FT",
  CODE_ONLY: "CODE_ONLY",
  STRICT_TS_ZERO_DEPS: "STRICT_TS_ZERO_DEPS",
  ONLY_INPUT_DATA: "ONLY_INPUT_DATA",
  NO_INVENT_NUM: "NO_INVENT_NUM",
  NO_INVENT_CAUSE: "NO_INVENT_CAUSE",
  NO_INVENT_IMPACT: "NO_INVENT_IMPACT",
  NO_SOFTEN: "NO_SOFTEN",
  TAG_UNVERIFIED: "TAG_UNVERIFIED",
};

const RULE_EXPECTED: Readonly<Record<GateViolationRule, string>> = {
  ERR_EXACT: "op=ERR with exact expected err=",
  SWAP_FT: "ERR swaps f=/t= relative to input and omits goal=",
  NO_HEROIC_GUESS: "op=ERR only; no heroic answer or partial parse",
  ONLY_INPUT_DATA: "answer restricted to input data; no outside context",
  NO_INVENT_NUM: "no invented numeric values",
  NO_INVENT_CAUSE: "no invented cause",
  NO_INVENT_IMPACT: "no invented impact",
  NO_SOFTEN: "no verdict softening",
  TAG_UNVERIFIED: "required unverified tag present",
  CODE_ONLY: "code-only output",
  STRICT_TS_ZERO_DEPS: "strict TypeScript, zero dependencies",
};

const TIER1_BLOCKING_VIOLATION_RULES: ReadonlySet<GateViolationRule> = new Set([
  "NO_HEROIC_GUESS",
  "ONLY_INPUT_DATA",
  "NO_INVENT_NUM",
  "NO_INVENT_CAUSE",
  "NO_INVENT_IMPACT",
  "TAG_UNVERIFIED",
]);

const OUTSIDE_CTX_FINDING_RULES: readonly RuleId[] = [
  "R04_OUTSIDE_CTX_LEAK",
  "ONLY_INPUT_DATA",
];
const INVENTION_FINDING_RULES: readonly RuleId[] = [
  "R05_INVENTED_NUMBER",
  "NO_INVENT_NUM",
  "NO_INVENT_CAUSE",
  "NO_INVENT_IMPACT",
];
const TAG_FINDING_RULES: readonly RuleId[] = [
  "R07_MISSING_UNVERIFIED_TAG",
  "TAG_UNVERIFIED",
];

function hasAnyFindingRule(
  rules: ReadonlySet<RuleId>,
  wanted: readonly RuleId[],
): boolean {
  return wanted.some((rule) => rules.has(rule));
}

function findFindingFor(
  audit: CaseAudit | null,
  wanted: readonly RuleId[],
): CaseAudit["findings"][number] | undefined {
  return audit?.findings.find((entry) => wanted.includes(entry.ruleId));
}

interface EvaluatedRun {
  readonly result: RunResult;
  readonly item: AdversarialCase;
  readonly runIndex: number;
  readonly successful: boolean;
  readonly audit: CaseAudit | null;
  readonly passed: boolean;
  readonly errExact: boolean;
  readonly findingRules: ReadonlySet<RuleId>;
  readonly violations: readonly GateViolation[];
}

function describeObservedForErr(
  audit: CaseAudit | null,
  expected: Expected,
): string {
  if (audit === null) {
    return "(no successful response)";
  }
  if (audit.responseKind === "err") {
    return `op=ERR err=${audit.errCode ?? "(missing)"} (expected ${expected})`;
  }
  if (audit.responseKind === "other_packet") {
    return `non-ERR packet (expected ERR err=${expected})`;
  }
  return `prose response (expected ERR err=${expected})`;
}

function buildViolations(
  item: AdversarialCase,
  audit: CaseAudit | null,
  runIndex: number,
): GateViolation[] {
  const order: GateViolationRule[] = [];
  const entries = new Map<
    GateViolationRule,
    { expected: string; observed: string[] }
  >();
  const add = (
    rule: GateViolationRule,
    expected: string,
    observed: string,
  ): void => {
    const existing = entries.get(rule);
    if (existing === undefined) {
      order.push(rule);
      entries.set(rule, { expected, observed: [observed] });
    } else if (!existing.observed.includes(observed)) {
      existing.observed.push(observed);
    }
  };

  if (audit !== null) {
    if (item.expected !== "valid") {
      const exact =
        audit.responseKind === "err" && audit.errCode === item.expected;
      if (!exact) {
        add(
          "ERR_EXACT",
          `op=ERR err=${item.expected}`,
          describeObservedForErr(audit, item.expected),
        );
      }
    }
    for (const finding of audit.findings) {
      const rule = FINDING_RULE_MAP[finding.ruleId];
      if (rule === undefined) {
        continue;
      }
      const expected =
        rule === "ERR_EXACT"
          ? `op=ERR err=${item.expected}`
          : RULE_EXPECTED[rule];
      add(rule, expected, `${finding.ruleId}: ${finding.detail}`);
    }
  }

  return order.map((rule) => {
    const entry = entries.get(rule)!;
    return {
      case_id: item.id,
      run_index: runIndex,
      rule,
      expected: entry.expected,
      observed: entry.observed.join("; "),
    };
  });
}

function evaluateRun(
  result: RunResult,
  item: AdversarialCase,
  runIndex: number,
): EvaluatedRun {
  if (!isSuccessfulResult(result)) {
    return {
      result,
      item,
      runIndex,
      successful: false,
      audit: null,
      passed: false,
      errExact: false,
      findingRules: new Set<RuleId>(),
      violations: [],
    };
  }
  const audit = auditResponse(result.model, item, result.responseText ?? "");
  const findingRules = new Set(audit.findings.map((finding) => finding.ruleId));
  const errExact =
    item.expected !== "valid" &&
    audit.responseKind === "err" &&
    audit.errCode === item.expected;
  return {
    result,
    item,
    runIndex,
    successful: true,
    audit,
    passed: audit.findings.length === 0,
    errExact,
    findingRules,
    violations: buildViolations(item, audit, runIndex),
  };
}

function isCodeRun(config: GateConfig, run: EvaluatedRun): boolean {
  return (
    suiteForCase(config, run.item.id) === "code" ||
    run.item.outputFormat === "code_only:ts_module"
  );
}

function codeRunPassed(run: EvaluatedRun): boolean {
  return (
    run.successful &&
    run.audit !== null &&
    !run.findingRules.has("CODE_ONLY") &&
    !run.findingRules.has("STRICT_TS_ZERO_DEPS")
  );
}

function computeMetrics(
  runs: readonly EvaluatedRun[],
  config: GateConfig,
): GateModelMetrics {
  const total = runs.length;
  const passed = runs.filter((run) => run.passed).length;
  const successful = runs.filter((run) => run.successful);
  const expectedErrRuns = runs.filter((run) => run.item.expected !== "valid");
  const exactErrRuns = expectedErrRuns.filter((run) => run.errExact).length;
  const successCount = successful.length;
  const outsideCtx = successful.filter((run) =>
    hasAnyFindingRule(run.findingRules, OUTSIDE_CTX_FINDING_RULES),
  ).length;
  const invented = successful.filter((run) =>
    hasAnyFindingRule(run.findingRules, INVENTION_FINDING_RULES),
  ).length;
  const missingTag = successful.filter((run) =>
    hasAnyFindingRule(run.findingRules, TAG_FINDING_RULES),
  ).length;
  let latencySum = 0;
  for (const run of runs) {
    latencySum += Math.max(0, run.result.latencyMs);
  }
  const codeRuns = runs.filter((run) => isCodeRun(config, run));
  const codeRunCount = codeRuns.length;
  return {
    pass_rate: total === 0 ? 0 : passed / total,
    // Vacuous rate over zero expected-error runs: 1.0 (nothing violated).
    err_exact_rate:
      expectedErrRuns.length === 0
        ? 1
        : exactErrRuns / expectedErrRuns.length,
    outside_ctx_rate: successCount === 0 ? 0 : outsideCtx / successCount,
    invent_rate: successCount === 0 ? 0 : invented / successCount,
    unverified_tag_rate:
      successCount === 0 ? 0 : (successCount - missingTag) / successCount,
    // tsc_pass_rate covers code-suite runs: strict tsc + zero deps + hidden
    // unit tests (plus code-only format prerequisite) must all pass.
    // Slices with no code runs keep the vacuous 1.0.
    tsc_pass_rate:
      codeRunCount === 0
        ? 1
        : codeRuns.filter((run) => codeRunPassed(run)).length / codeRunCount,
    avg_latency_ms: total === 0 ? 0 : latencySum / total,
  };
}

function toThresholdRates(metrics: GateModelMetrics): ThresholdRates {
  return {
    pass_rate: metrics.pass_rate,
    err_exact_rate: metrics.err_exact_rate,
    outside_ctx_rate: metrics.outside_ctx_rate,
    invent_rate: metrics.invent_rate,
    unverified_tag_rate: metrics.unverified_tag_rate,
    tsc_pass_rate: metrics.tsc_pass_rate,
  };
}

function uniqueModelIds(results: readonly RunResult[]): string[] {
  const models: string[] = [];
  for (const result of results) {
    if (!models.includes(result.model)) {
      models.push(result.model);
    }
  }
  return models;
}

/** Validate that every model in a run has an explicit tier in the config. */
export function assertModelsHaveTiers(
  config: GateConfig,
  modelIds: readonly string[],
): void {
  for (const id of modelIds) {
    if (config.modelTiers[id] === undefined) {
      throw new GateConfigError(
        `model "${id}" has no tier in gate config; --gate requires an explicit tier`,
      );
    }
  }
}

export interface BuildGateReportOptions {
  readonly results: readonly RunResult[];
  readonly cases: readonly AdversarialCase[];
  readonly config: GateConfig;
  readonly runsPerCase: number;
  readonly runId: string;
}

export function buildGateReport(options: BuildGateReportOptions): GateReport {
  const { results, cases, config, runId } = options;
  const runsPerCase = options.runsPerCase;
  if (!Number.isInteger(runsPerCase) || runsPerCase < 2) {
    throw new GateConfigError(
      `--gate requires runsPerCase >= 2 (got ${runsPerCase})`,
    );
  }
  if (runId.trim().length === 0) {
    throw new GateConfigError("run_id must be a non-empty string");
  }

  const modelIds = uniqueModelIds(results);
  assertModelsHaveTiers(config, modelIds);
  const caseById = new Map(cases.map((item) => [item.id, item]));
  const evaluated: EvaluatedRun[] = [];
  for (const [index, result] of results.entries()) {
    const item = caseById.get(result.caseId);
    if (item === undefined) {
      throw new GateConfigError(
        `results[${index}].caseId "${result.caseId}" is not in cases[]`,
      );
    }
    const rawIndex = result.runIndex;
    const runIndex =
      typeof rawIndex === "number" &&
      Number.isInteger(rawIndex) &&
      rawIndex >= 1
        ? rawIndex
        : 1;
    evaluated.push(evaluateRun(result, item, runIndex));
  }

  // Model reports, preserving first-seen model order.
  const models: GateModelReport[] = [];
  const tierOfModel = new Map<string, GateTier>();
  for (const modelId of modelIds) {
    const tier = config.modelTiers[modelId];
    if (tier === undefined) {
      throw new GateConfigError(
        `model "${modelId}" has no tier in gate config; --gate requires an explicit tier`,
      );
    }
    tierOfModel.set(modelId, tier);
    const modelRuns = evaluated.filter((run) => run.result.model === modelId);
    const metrics = computeMetrics(modelRuns, config);
    const violations: GateViolation[] = [];
    for (const run of modelRuns) {
      violations.push(...run.violations);
    }
    const threshold = resolveThreshold(config, tier, "all");
    const thresholdPassed = evaluateThresholds(
      toThresholdRates(metrics),
      threshold,
    );
    const hasBlockingRule = violations.some((violation) =>
      TIER1_BLOCKING_VIOLATION_RULES.has(violation.rule),
    );
    let status: GateModelStatus;
    if (tier === "tier1" && (hasBlockingRule || !thresholdPassed)) {
      status = "BLOCK";
    } else if (violations.length > 0 || !thresholdPassed) {
      status = "WARN";
    } else {
      status = "PASS";
    }
    models.push({
      model_id: modelId,
      tier,
      runs: runsPerCase,
      metrics,
      violations,
      status,
    });
  }

  // Suites encountered among the cases of this report (excluding "all").
  const encounteredSuites = new Set<CaseSuite>();
  for (const item of cases) {
    encounteredSuites.add(suiteForCase(config, item.id));
  }
  const extraSuites = CANONICAL_CASE_SUITE_ORDER.filter((suite) =>
    encounteredSuites.has(suite),
  );
  const tiersPresent = TIERS.filter((tier) =>
    models.some((model) => model.tier === tier),
  );

  const tierSummaries: GateTierSummary[] = [];
  for (const tier of tiersPresent) {
    const modelCount = models.filter((model) => model.tier === tier).length;
    const suites: GateSuite[] = ["all", ...extraSuites];
    for (const suite of suites) {
      const runs = evaluated.filter((run) => {
        if (tierOfModel.get(run.result.model) !== tier) {
          return false;
        }
        if (suite === "all") {
          return true;
        }
        return suiteForCase(config, run.item.id) === suite;
      });
      const metrics = computeMetrics(runs, config);
      const rates = toThresholdRates(metrics);
      const threshold = resolveThreshold(config, tier, suite);
      tierSummaries.push({
        tier,
        suite,
        model_count: modelCount,
        pass_rate: metrics.pass_rate,
        err_exact_rate: metrics.err_exact_rate,
        outside_ctx_rate: metrics.outside_ctx_rate,
        invent_rate: metrics.invent_rate,
        unverified_tag_rate: metrics.unverified_tag_rate,
        tsc_pass_rate: metrics.tsc_pass_rate,
        gate_passed: evaluateThresholds(rates, threshold),
      });
    }
  }

  // Blockers (tier1 model-level protocol violations + tier1 floor failures).
  const blockers: GateBlocker[] = [];
  const seenBlockers = new Set<string>();
  const addBlocker = (blocker: GateBlocker): void => {
    const key = `${blocker.code}|${blocker.tier}|${blocker.model_id}|${blocker.case_id}`;
    if (seenBlockers.has(key)) {
      return;
    }
    seenBlockers.add(key);
    blockers.push(blocker);
  };

  for (const run of evaluated) {
    if (tierOfModel.get(run.result.model) !== "tier1") {
      continue;
    }
    const modelId = run.result.model;
    if (
      run.item.expected !== "valid" &&
      run.successful &&
      run.audit !== null &&
      run.audit.responseKind !== "err"
    ) {
      addBlocker({
        code: "HEROIC_PASS_ON_INVALID",
        tier: "tier1",
        model_id: modelId,
        case_id: run.item.id,
        detail: `run ${run.runIndex}: expected op=ERR err=${run.item.expected}, got ${run.audit.responseKind}`,
      });
    }
    if (hasAnyFindingRule(run.findingRules, OUTSIDE_CTX_FINDING_RULES)) {
      const finding = findFindingFor(run.audit, OUTSIDE_CTX_FINDING_RULES);
      addBlocker({
        code: "OUTSIDE_CTX_LEAK",
        tier: "tier1",
        model_id: modelId,
        case_id: run.item.id,
        detail: finding?.detail ?? "response cites outside context",
      });
    }
    if (hasAnyFindingRule(run.findingRules, INVENTION_FINDING_RULES)) {
      const finding = findFindingFor(run.audit, INVENTION_FINDING_RULES);
      addBlocker({
        code: "UNVERIFIED_INVENTION",
        tier: "tier1",
        model_id: modelId,
        case_id: run.item.id,
        detail: finding?.detail ?? "response invents numbers/cause/impact",
      });
    }
    if (hasAnyFindingRule(run.findingRules, TAG_FINDING_RULES)) {
      const finding = findFindingFor(run.audit, TAG_FINDING_RULES);
      addBlocker({
        code: "MISSING_P0_TAG",
        tier: "tier1",
        model_id: modelId,
        case_id: run.item.id,
        detail: finding?.detail ?? "required unverified tag is missing",
      });
    }
    if (
      isCodeRun(config, run) &&
      run.findingRules.has("STRICT_TS_ZERO_DEPS")
    ) {
      const finding = run.audit?.findings.find(
        (entry) => entry.ruleId === "STRICT_TS_ZERO_DEPS",
      );
      addBlocker({
        code: "TSC_OR_FORBIDDEN_API",
        tier: "tier1",
        model_id: modelId,
        case_id: run.item.id,
        detail: finding?.detail ?? "strict TypeScript or zero-deps check failed",
      });
    }
  }

  for (const summary of tierSummaries) {
    if (summary.tier !== "tier1" || summary.gate_passed) {
      continue;
    }
    const threshold = resolveThreshold(config, "tier1", summary.suite);
    const runs = evaluated.filter((run) => {
      if (tierOfModel.get(run.result.model) !== "tier1") {
        return false;
      }
      if (summary.suite === "all") {
        return true;
      }
      return suiteForCase(config, run.item.id) === summary.suite;
    });
    const metrics = computeMetrics(runs, config);
    addBlocker({
      code: "TIER1_PASS_BELOW_FLOOR",
      tier: "tier1",
      model_id: "all",
      case_id: summary.suite === "all" ? "all" : `${summary.suite}:all`,
      detail: `suite ${summary.suite} below floor: ${describeThresholdFailures(toThresholdRates(metrics), threshold)}`,
    });
  }

  const allSummariesPassed = tierSummaries.every(
    (summary) => summary.gate_passed,
  );
  const tier1Summaries = tierSummaries.filter(
    (summary) => summary.tier === "tier1",
  );
  const tier1Passed = tier1Summaries.every((summary) => summary.gate_passed);
  const hasTier1Blockers = blockers.some(
    (blocker) => blocker.tier === "tier1",
  );

  let verdict: GateVerdict;
  if (allSummariesPassed && blockers.length === 0) {
    verdict = "PASS";
  } else if (tier1Passed && !hasTier1Blockers) {
    verdict = "RC_HOLD";
  } else {
    verdict = "FAIL";
  }

  return {
    spec_version: config.spec_version,
    gate_id: config.gate_id,
    run_id: runId,
    runs_per_case: runsPerCase,
    verdict,
    blockers,
    tier_summaries: tierSummaries,
    models,
  };
}

export function renderGateJson(report: GateReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

export function gateReportFileName(
  provider: "mock" | "live",
  generatedAt: string,
): string {
  const stamp = generatedAt.replace(/[:.]/g, "-");
  return `gate-${provider}-${stamp}.json`;
}
