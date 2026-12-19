// H04: repeatable CLI for the MW v1.3.0 OpenRouter bench.
//
// Default provider is the offline mock: network is only possible with the
// explicit --live (alias --real) flag, and --dry-run never constructs a live
// provider or reads OPENROUTER_API_KEY.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AdversarialCase, ModelInfo, RunResult } from "./types.ts";
import { isExpected, isSuccessfulResult } from "./types.ts";
import {
  findCodeCase,
  findTextCase,
  generateCases,
  generateCodeCases,
  generateTextCases,
} from "./generator.ts";
import {
  OPENROUTER_BASE_URL,
  MOCK_MODELS,
  createLiveProvider,
  createMockProvider,
  errorMessage,
  runMatrix,
  selectModelSet,
  type Provider,
  type SkippedModel,
} from "./runner.ts";
import {
  auditResults,
  emptyRuleCounts,
  RULE_IDS,
  type RuleId,
} from "./auditor.ts";
import {
  buildBenchSummary,
  renderJson,
  renderMarkdown,
  reportFileStem,
  type BenchConfig,
  type BenchPlan,
  type BenchReport,
} from "./report.ts";
import {
  GateConfigError,
  assertModelsHaveTiers,
  buildGateReport,
  gateReportFileName,
  loadGateConfig,
  renderGateJson,
  resolveThreshold,
  type GateConfig,
} from "./gate.ts";

const PACKAGE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const CORE_REFERENCE_PATH = path.resolve(
  PACKAGE_DIR,
  "..",
  "..",
  "docs",
  "CORE.md",
);

export interface CliIO {
  readonly cwd: string;
  readonly env: Record<string, string | undefined>;
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
  readonly fetchImpl: typeof fetch | undefined;
  readonly now: () => Date;
}

export interface ParsedCliArgs {
  readonly help: boolean;
  readonly mockExplicit: boolean;
  readonly live: boolean;
  readonly dryRun: boolean;
  readonly reaudit: string | null;
  readonly models: readonly string[];
  readonly filter: string | null;
  readonly limit: number | null;
  readonly concurrency: number;
  readonly timeoutMs: number;
  readonly maxTokens: number;
  readonly temperature: number;
  readonly outDir: string | null;
  readonly cases: readonly string[];
  readonly freeRpm: number;
  readonly maxRetries: number;
  readonly exclude: readonly string[];
  readonly reasoning: "off" | "default";
  readonly promptMode: "framed" | "raw" | "core";
  readonly systemPrompt: string | null;
  readonly runsPerCase: number;
  readonly gate: boolean;
  readonly gateConfig: string | null;
}

export interface CliOutcome {
  readonly exitCode: number;
  readonly files: readonly string[];
  readonly report: BenchReport | null;
}

function failUsage(message: string): never {
  const error = new Error(message) as Error & { exitCode: number };
  error.exitCode = 2;
  throw error;
}

function failRun(message: string): never {
  const error = new Error(message) as Error & { exitCode: number };
  error.exitCode = 1;
  throw error;
}

function extractExitCode(error: unknown): number | null {
  if (error instanceof Error) {
    const code = (error as Error & { exitCode?: unknown }).exitCode;
    if (typeof code === "number") {
      return code;
    }
  }
  return null;
}

export function helpText(): string {
  return [
    "Microwire MW v1.3.0 OpenRouter bench",
    "",
    "Usage: node src/cli.ts [flags]",
    "",
    "Provider flags:",
    "  --mock                  Use the deterministic offline mock provider (default).",
    "  --live, --real          Enable live OpenRouter network calls (requires OPENROUTER_API_KEY).",
    "  --dry-run               Print the planned model selection/requests and exit without network.",
    "",
    "Offline re-audit:",
    "  --reaudit <report.json> Re-run the current auditor over a saved JSON report",
    "                          (network-free) and write new JSON + Markdown reports.",
    "",
    "Model selection:",
    "  --models <id,id>        Explicit model ids (repeatable, comma-separated).",
    "  --filter <substring>    Keep models whose id contains substring (case-insensitive).",
    "  --limit <n>             Keep at most n models after filtering.",
    "  --exclude <substring>   Skip models whose id contains substring (repeatable,",
    "                          comma-separated, case-insensitive). Toolcall models",
    "                          (id contains \"toolcall\") are auto-skipped.",
    "  --cases <id,id>         Run only the listed case ids (repeatable, comma-separated).",
    "",
    "Execution:",
    "  --concurrency <n>       Max in-flight requests (default: 4).",
    "  --timeout <ms>          Per-request timeout in milliseconds (default: 30000).",
    "  --max-retries <n>       Maximum HTTP attempts per request, including the",
    "                          first (default: 5; retries 429/5xx/network only).",
    "  --free-rpm <n>          Free-model request pace per minute, applied to model",
    "                          ids containing \":free\" (default: 20).",
    "  --max-tokens <n>        Completion max_tokens (default: 400).",
    "  --temperature <num>     Completion temperature (default: 0).",
    "  --reasoning <off|default>",
    "                          Live requests only: \"off\" sends reasoning.enabled=false",
    "                          so reasoning models spend max_tokens on content",
    "                          (default: default).",
    "  --prompt <framed|raw|core>",
    "                          Prompt mode: framed sends the instruction plus the",
    "                          packet with a per-suite system prompt; raw sends only",
    "                          the packet text; core sends docs/CORE.md followed by",
    "                          the packet and omits the system message by default",
    "                          (default: framed).",
    "  --system <text>         Override the system prompt for every case.",
    "                          With --prompt raw/core and no --system, no",
    "                          system message is sent.",
    "  --runs-per-case <n>     Repeat every (model, case) n times (default: 1).",
    "                          Results carry runIndex 1..n; plannedRequests = models x cases x n.",
    "  --out <dir>             Report directory for run/reaudit output (default: bench/openrouter/reports).",
    "  -h, --help              Show this help.",
    "",
    "MW v1.3.0 release gate:",
    "  --gate                  After a run (or --reaudit), build gate_report JSON",
    "                          (requires --runs-per-case >= 2).",
    "  --gate-config <path>    Gate config with thresholds, 12-model tiers and",
    "                          case suites (default: bench/openrouter/gates.v130.json).",
    "",
    "Environment:",
    "  OPENROUTER_API_KEY      Read only for a real --live run; never printed.",
    "                          Mock runs and --dry-run are fully offline.",
  ].join("\n");
}

function parsePositiveInt(value: string, name: string): number {
  if (!/^[1-9]\d*$/.test(value)) {
    failUsage(`${name} must be a positive integer, got "${value}"`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    failUsage(`${name} is out of range: "${value}"`);
  }
  return parsed;
}

function parseNonNegativeNumber(value: string, name: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    failUsage(`${name} must be a non-negative number, got "${value}"`);
  }
  return parsed;
}

function splitList(value: string): string[] {
  return value
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  let help = false;
  let mockExplicit = false;
  let live = false;
  let dryRun = false;
  let reaudit: string | null = null;
  const models: string[] = [];
  let filter: string | null = null;
  let limit: number | null = null;
  let concurrency = 4;
  let timeoutMs = 30_000;
  let maxTokens = 400;
  let temperature = 0;
  let outDir: string | null = null;
  const cases: string[] = [];
  let freeRpm = 20;
  let maxRetries = 5;
  const exclude: string[] = [];
  let reasoning: "off" | "default" = "default";
  let promptMode: "framed" | "raw" | "core" = "framed";
  let systemPrompt: string | null = null;
  let runsPerCase = 1;
  let gate = false;
  let gateConfig: string | null = null;

  let i = 0;
  while (i < argv.length) {
    const raw = argv[i]!;
    i += 1;
    if (raw === "-h") {
      help = true;
      continue;
    }
    if (!raw.startsWith("--")) {
      failUsage(`unexpected argument: "${raw}"`);
    }
    const eq = raw.indexOf("=");
    const name = eq >= 0 ? raw.slice(0, eq) : raw;
    const inline = eq >= 0 ? raw.slice(eq + 1) : undefined;
    const noInline = (): void => {
      if (inline !== undefined) {
        failUsage(`${name} does not take a value`);
      }
    };
    const value = (): string => {
      if (inline !== undefined) {
        return inline;
      }
      const next = argv[i];
      if (next === undefined) {
        failUsage(`missing value for ${name}`);
      }
      i += 1;
      return next;
    };

    switch (name) {
      case "--help":
        noInline();
        help = true;
        break;
      case "--mock":
        noInline();
        mockExplicit = true;
        break;
      case "--live":
      case "--real":
        noInline();
        live = true;
        break;
      case "--dry-run":
        noInline();
        dryRun = true;
        break;
      case "--reaudit": {
        const target = value();
        if (target.trim().length === 0) {
          failUsage("--reaudit requires a report path");
        }
        reaudit = target;
        break;
      }
      case "--models":
        models.push(...splitList(value()));
        break;
      case "--cases":
        cases.push(...splitList(value()));
        break;
      case "--exclude":
        exclude.push(...splitList(value()));
        break;
      case "--free-rpm":
        freeRpm = parsePositiveInt(value(), "--free-rpm");
        break;
      case "--max-retries":
        maxRetries = parsePositiveInt(value(), "--max-retries");
        break;
      case "--filter":
        filter = value();
        break;
      case "--limit":
        limit = parsePositiveInt(value(), "--limit");
        break;
      case "--concurrency":
        concurrency = parsePositiveInt(value(), "--concurrency");
        break;
      case "--timeout":
        timeoutMs = parsePositiveInt(value(), "--timeout");
        break;
      case "--max-tokens":
        maxTokens = parsePositiveInt(value(), "--max-tokens");
        break;
      case "--temperature":
        temperature = parseNonNegativeNumber(value(), "--temperature");
        break;
      case "--reasoning": {
        const mode = value();
        if (mode !== "off" && mode !== "default") {
          failUsage(`--reasoning must be "off" or "default", got "${mode}"`);
        }
        reasoning = mode;
        break;
      }
      case "--prompt": {
        const mode = value();
        if (mode !== "framed" && mode !== "raw" && mode !== "core") {
          failUsage(
            `--prompt must be "framed", "raw" or "core", got "${mode}"`,
          );
        }
        promptMode = mode;
        break;
      }
      case "--system":
        systemPrompt = value();
        break;
      case "--runs-per-case":
        runsPerCase = parsePositiveInt(value(), "--runs-per-case");
        break;
      case "--gate":
        noInline();
        gate = true;
        break;
      case "--gate-config": {
        const target = value();
        if (target.trim().length === 0) {
          failUsage("--gate-config requires a path");
        }
        gateConfig = target;
        break;
      }
      case "--out":
        outDir = value();
        break;
      default:
        failUsage(`unknown flag: ${name}`);
    }
  }

  if (mockExplicit && live) {
    failUsage("--mock and --live are mutually exclusive");
  }
  if (reaudit !== null && live) {
    failUsage("--reaudit is offline and cannot be combined with --live");
  }
  if (gate && runsPerCase < 2) {
    failUsage("--gate requires --runs-per-case >= 2");
  }

  return {
    help,
    mockExplicit,
    live,
    dryRun,
    reaudit,
    models,
    filter,
    limit,
    concurrency,
    timeoutMs,
    maxTokens,
    temperature,
    outDir,
    cases,
    freeRpm,
    maxRetries,
    exclude,
    reasoning,
    promptMode,
    systemPrompt,
    runsPerCase,
    gate,
    gateConfig,
  };
}

function selectCases(
  allCases: readonly AdversarialCase[],
  requested: readonly string[],
): AdversarialCase[] {
  if (requested.length === 0) {
    return [...allCases];
  }
  const wanted: string[] = [];
  for (const id of requested) {
    if (!wanted.includes(id)) {
      wanted.push(id);
    }
  }
  const known = new Set(allCases.map((item) => item.id));
  const unknown = wanted.filter((id) => !known.has(id));
  if (unknown.length > 0) {
    failUsage(`unknown case id(s): ${unknown.join(", ")}`);
  }
  const wantedSet = new Set(wanted);
  return allCases.filter((item) => wantedSet.has(item.id));
}

function dedupe(values: readonly string[]): string[] {
  const result: string[] = [];
  for (const value of values) {
    if (!result.includes(value)) {
      result.push(value);
    }
  }
  return result;
}

function buildConfig(args: ParsedCliArgs): BenchConfig {
  return {
    baseUrl: OPENROUTER_BASE_URL,
    concurrency: args.concurrency,
    timeoutMs: args.timeoutMs,
    maxTokens: args.maxTokens,
    temperature: args.temperature,
    modelFilter: args.filter,
    limit: args.limit,
    requestedModels: dedupe(args.models),
    requestedCases: dedupe(args.cases),
    freeRpm: args.freeRpm,
    maxRetries: args.maxRetries,
    exclude: dedupe(args.exclude),
    promptMode: args.promptMode,
    runsPerCase: args.runsPerCase,
  };
}

function resolveIO(io?: Partial<CliIO>): CliIO {
  return {
    cwd: io?.cwd ?? process.cwd(),
    env: io?.env ?? process.env,
    stdout:
      io?.stdout ??
      ((line: string) => {
        process.stdout.write(`${line}\n`);
      }),
    stderr:
      io?.stderr ??
      ((line: string) => {
        process.stderr.write(`${line}\n`);
      }),
    fetchImpl: io?.fetchImpl,
    now: io?.now ?? (() => new Date()),
  };
}

async function writeReportFiles(
  outDir: string,
  report: BenchReport,
): Promise<string[]> {
  await mkdir(outDir, { recursive: true });
  const stem = reportFileStem(report.mode, report.provider, report.generatedAt);
  const jsonPath = path.join(outDir, `${stem}.json`);
  const markdownPath = path.join(outDir, `${stem}.md`);
  await writeFile(jsonPath, renderJson(report), "utf8");
  await writeFile(markdownPath, renderMarkdown(report), "utf8");
  return [jsonPath, markdownPath];
}

function resolveOutDir(args: ParsedCliArgs, cwd: string): string {
  return args.outDir !== null
    ? path.resolve(cwd, args.outDir)
    : path.join(PACKAGE_DIR, "reports");
}

function resolveGateConfigPath(args: ParsedCliArgs, cwd: string): string {
  return args.gateConfig !== null
    ? path.resolve(cwd, args.gateConfig)
    : path.join(PACKAGE_DIR, "gates.v130.json");
}

async function loadGateConfigForCli(filePath: string): Promise<GateConfig> {
  try {
    return await loadGateConfig(filePath);
  } catch (error) {
    failUsage(`--gate-config ${filePath}: ${errorMessage(error)}`);
  }
}

function validateGateModels(
  config: GateConfig,
  modelIds: readonly string[],
): void {
  const unique: string[] = [];
  for (const id of modelIds) {
    if (!unique.includes(id)) {
      unique.push(id);
    }
  }
  try {
    assertModelsHaveTiers(config, unique);
    const tiers = new Set(unique.map((id) => config.modelTiers[id]!));
    for (const tier of tiers) {
      resolveThreshold(config, tier, "all");
    }
  } catch (error) {
    if (error instanceof GateConfigError) {
      failUsage(error.message);
    }
    throw error;
  }
}

async function writeGateReportFile(
  outDir: string,
  provider: "mock" | "live",
  generatedAt: string,
  gateReport: ReturnType<typeof buildGateReport>,
): Promise<string> {
  await mkdir(outDir, { recursive: true });
  const gatePath = path.join(
    outDir,
    gateReportFileName(provider, generatedAt),
  );
  await writeFile(gatePath, renderGateJson(gateReport), "utf8");
  return gatePath;
}

function failNoModels(skipped: readonly SkippedModel[]): never {
  const detail =
    skipped.length > 0
      ? `; skipped: ${skipped.map((item) => `${item.id} (${item.reason})`).join("; ")}`
      : "";
  failUsage(
    `no models selected (check --models/--filter/--limit/--exclude)${detail}`,
  );
}

// ---------------------------------------------------------------------------
// Offline re-audit of a saved report
// ---------------------------------------------------------------------------

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isNumberOrNull(value: unknown): value is number | null {
  return value === null || typeof value === "number";
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string")
  );
}

function failReport(sourcePath: string, reason: string): never {
  failRun(`--reaudit report ${sourcePath}: ${reason}`);
}

function defaultReauditConfig(): BenchConfig {
  return {
    baseUrl: OPENROUTER_BASE_URL,
    concurrency: 4,
    timeoutMs: 30_000,
    maxTokens: 400,
    temperature: 0,
    modelFilter: null,
    limit: null,
    requestedModels: [],
    requestedCases: [],
    freeRpm: 20,
    maxRetries: 5,
    exclude: [],
    promptMode: "framed",
    runsPerCase: 1,
  };
}

function validateConfig(value: unknown, sourcePath: string): BenchConfig {
  if (!isPlainRecord(value)) {
    failReport(sourcePath, "config must be an object");
  }
  if (
    typeof value.baseUrl !== "string" ||
    typeof value.concurrency !== "number" ||
    typeof value.timeoutMs !== "number" ||
    typeof value.maxTokens !== "number" ||
    typeof value.temperature !== "number" ||
    !isStringOrNull(value.modelFilter) ||
    !isNumberOrNull(value.limit) ||
    !isStringArray(value.requestedModels) ||
    !isStringArray(value.requestedCases) ||
    typeof value.freeRpm !== "number" ||
    typeof value.maxRetries !== "number" ||
    !isStringArray(value.exclude)
  ) {
    failReport(sourcePath, "config is missing required fields");
  }
  let promptMode: "framed" | "raw" | "core" = "framed";
  if (value.promptMode !== undefined) {
    if (
      value.promptMode !== "framed" &&
      value.promptMode !== "raw" &&
      value.promptMode !== "core"
    ) {
      failReport(
        sourcePath,
        'config.promptMode must be "framed", "raw" or "core"',
      );
    }
    promptMode = value.promptMode;
  }
  let runsPerCase = 1;
  if (value.runsPerCase !== undefined) {
    if (
      typeof value.runsPerCase !== "number" ||
      !Number.isInteger(value.runsPerCase) ||
      value.runsPerCase < 1
    ) {
      failReport(sourcePath, "config.runsPerCase must be a positive integer");
    }
    runsPerCase = value.runsPerCase;
  }
  return {
    baseUrl: value.baseUrl,
    concurrency: value.concurrency,
    timeoutMs: value.timeoutMs,
    maxTokens: value.maxTokens,
    temperature: value.temperature,
    modelFilter: value.modelFilter,
    limit: value.limit,
    requestedModels: value.requestedModels,
    requestedCases: value.requestedCases,
    freeRpm: value.freeRpm,
    maxRetries: value.maxRetries,
    exclude: value.exclude,
    promptMode,
    runsPerCase,
  };
}

function validatePlan(value: unknown, sourcePath: string): BenchPlan {
  if (!isPlainRecord(value)) {
    failReport(sourcePath, "plan must be an object");
  }
  const modelListSources = [
    "mock_catalog",
    "live_model_list",
    "explicit_models",
    "not_fetched_dry_run",
  ];
  if (
    !isStringArray(value.models) ||
    !isNumberOrNull(value.plannedRequests) ||
    typeof value.modelListSource !== "string" ||
    !modelListSources.includes(value.modelListSource) ||
    !isStringOrNull(value.note) ||
    !Array.isArray(value.skipped)
  ) {
    failReport(sourcePath, "plan is missing required fields");
  }
  const skipped: SkippedModel[] = [];
  for (const [index, item] of value.skipped.entries()) {
    if (
      !isPlainRecord(item) ||
      typeof item.id !== "string" ||
      typeof item.reason !== "string"
    ) {
      failReport(
        sourcePath,
        `plan.skipped[${index}] must have string id and reason`,
      );
    }
    skipped.push({ id: item.id, reason: item.reason });
  }
  return {
    models: value.models,
    plannedRequests: value.plannedRequests,
    modelListSource: value.modelListSource as BenchPlan["modelListSource"],
    note: value.note,
    skipped,
  };
}

function reconstructPlan(results: readonly RunResult[]): BenchPlan {
  const models: string[] = [];
  for (const result of results) {
    if (!models.includes(result.model)) {
      models.push(result.model);
    }
  }
  return {
    models,
    plannedRequests: null,
    modelListSource: "explicit_models",
    note: "source report had no plan; models reconstructed from results",
    skipped: [],
  };
}

function validateCases(value: unknown, sourcePath: string): AdversarialCase[] {
  if (!Array.isArray(value) || value.length === 0) {
    failReport(sourcePath, "cases[] is missing or empty");
  }
  const cases: AdversarialCase[] = [];
  for (const [index, item] of value.entries()) {
    if (!isPlainRecord(item)) {
      failReport(sourcePath, `cases[${index}] must be an object`);
    }
    if (
      typeof item.id !== "string" ||
      typeof item.category !== "string" ||
      typeof item.packet !== "string"
    ) {
      failReport(sourcePath, `cases[${index}] needs id, category and packet strings`);
    }
    if (typeof item.expected !== "string" || !isExpected(item.expected)) {
      failReport(
        sourcePath,
        `cases[${index}].expected must be "valid" or an MW E_* code`,
      );
    }
    const codeDef = findCodeCase(item.id);
    const isCode =
      item.outputFormat === "code_only:ts_module" || codeDef !== undefined;
    const textDef = findTextCase(item.id);
    const isText =
      item.outputFormat === "text_only" ||
      item.suite === "text" ||
      textDef !== undefined;
    cases.push({
      id: item.id,
      category: item.category,
      expected: item.expected,
      packet: item.packet,
      instruction: typeof item.instruction === "string" ? item.instruction : "",
      rationale: typeof item.rationale === "string" ? item.rationale : "",
      outputFormat: isCode
        ? "code_only:ts_module"
        : isText
          ? "text_only"
          : "mw_packet_only",
      ...(isCode
        ? { suite: "code" as const }
        : isText
          ? { suite: "text" as const }
          : {}),
      tags: isStringArray(item.tags) ? item.tags : [],
      ...(isCode && codeDef?.hiddenTests !== undefined
        ? { hiddenTests: codeDef.hiddenTests }
        : {}),
    });
  }
  return cases;
}

function normalizeResult(
  raw: unknown,
  index: number,
  caseById: ReadonlyMap<string, AdversarialCase>,
  sourcePath: string,
): RunResult {
  if (!isPlainRecord(raw)) {
    failReport(sourcePath, `results[${index}] must be an object`);
  }
  if (typeof raw.model !== "string" || typeof raw.caseId !== "string") {
    failReport(sourcePath, `results[${index}] needs model and caseId strings`);
  }
  if (!isStringOrNull(raw.responseText)) {
    failReport(sourcePath, `results[${index}].responseText must be a string or null`);
  }
  if (typeof raw.status !== "number" && raw.status !== null) {
    failReport(sourcePath, `results[${index}].status must be a number or null`);
  }
  if (!isStringOrNull(raw.error)) {
    failReport(sourcePath, `results[${index}].error must be a string or null`);
  }
  const item = caseById.get(raw.caseId);
  if (item === undefined) {
    failReport(sourcePath, `results[${index}].caseId "${raw.caseId}" is not in cases[]`);
  }
  let runIndex: number | undefined;
  if (raw.runIndex !== undefined) {
    if (
      typeof raw.runIndex !== "number" ||
      !Number.isInteger(raw.runIndex) ||
      raw.runIndex < 1
    ) {
      failReport(sourcePath, `results[${index}].runIndex must be a positive integer`);
    }
    runIndex = raw.runIndex;
  }
  const expectedOk = typeof raw.expected === "string" && isExpected(raw.expected);
  return {
    model: raw.model,
    caseId: raw.caseId,
    category: typeof raw.category === "string" ? raw.category : item.category,
    expected: expectedOk
      ? (raw.expected as AdversarialCase["expected"])
      : item.expected,
    ...(runIndex !== undefined ? { runIndex } : {}),
    responseText: raw.responseText,
    usage:
      raw.usage === undefined || raw.usage === null
        ? null
        : (raw.usage as RunResult["usage"]),
    latencyMs: typeof raw.latencyMs === "number" ? raw.latencyMs : 0,
    status: raw.status,
    finishReason: isStringOrNull(raw.finishReason) ? raw.finishReason : null,
    error: raw.error,
    errorKind: isStringOrNull(raw.errorKind)
      ? (raw.errorKind as RunResult["errorKind"])
      : null,
    attempts: typeof raw.attempts === "number" ? raw.attempts : 0,
  };
}

interface NormalizedSavedReport {
  readonly provider: "mock" | "live";
  readonly config: BenchConfig;
  readonly cases: readonly AdversarialCase[];
  readonly plan: BenchPlan;
  readonly results: readonly RunResult[];
}

function normalizeSavedReport(
  value: unknown,
  sourcePath: string,
): NormalizedSavedReport {
  if (!isPlainRecord(value)) {
    failReport(sourcePath, "expected a JSON object");
  }
  if (!Array.isArray(value.results)) {
    failReport(sourcePath, "results[] is missing");
  }
  const cases =
    value.cases === undefined
      ? generateCases()
      : validateCases(value.cases, sourcePath);
  const caseById = new Map(cases.map((item) => [item.id, item]));
  const results = value.results.map((raw, index) =>
    normalizeResult(raw, index, caseById, sourcePath),
  );
  let provider: "mock" | "live" = "mock";
  if (value.provider !== undefined) {
    if (value.provider !== "mock" && value.provider !== "live") {
      failReport(sourcePath, 'provider must be "mock" or "live"');
    }
    provider = value.provider;
  }
  const config =
    value.config === undefined
      ? defaultReauditConfig()
      : validateConfig(value.config, sourcePath);
  const plan =
    value.plan === undefined
      ? reconstructPlan(results)
      : validatePlan(value.plan, sourcePath);
  return { provider, config, cases, plan, results };
}

function readRuleTotals(value: unknown): Record<RuleId, number> | null {
  if (!isPlainRecord(value)) {
    return null;
  }
  const totals = emptyRuleCounts();
  let found = false;
  for (const id of RULE_IDS) {
    const entry = value[id];
    if (typeof entry === "number" && Number.isFinite(entry)) {
      totals[id] = entry;
      found = true;
    }
  }
  return found ? totals : null;
}

function previousRuleTotals(value: unknown): Record<RuleId, number> | null {
  if (!isPlainRecord(value)) {
    return null;
  }
  if (isPlainRecord(value.audit)) {
    const fromAudit = readRuleTotals(value.audit.ruleTotals);
    if (fromAudit !== null) {
      return fromAudit;
    }
  }
  if (isPlainRecord(value.summary) && isPlainRecord(value.summary.audit)) {
    const fromSummary = readRuleTotals(value.summary.audit.findings_by_rule);
    if (fromSummary !== null) {
      return fromSummary;
    }
  }
  return null;
}

function sumRuleTotals(totals: Readonly<Record<RuleId, number>>): number {
  let total = 0;
  for (const id of RULE_IDS) {
    total += totals[id];
  }
  return total;
}

function formatRuleTotals(totals: Readonly<Record<RuleId, number>>): string {
  const entries = RULE_IDS.filter((id) => totals[id] > 0).map(
    (id) => `${id}=${totals[id]}`,
  );
  return entries.length > 0 ? entries.join(", ") : "(none)";
}

async function loadCoreReference(): Promise<string> {
  try {
    return await readFile(CORE_REFERENCE_PATH, "utf8");
  } catch (error) {
    failRun(
      `cannot read core prompt reference ${CORE_REFERENCE_PATH}: ${errorMessage(error)}`,
    );
  }
}

async function runReaudit(
  args: ParsedCliArgs,
  io: CliIO,
): Promise<CliOutcome> {
  if (args.reaudit === null) {
    failRun("internal error: --reaudit path is missing");
  }
  const sourcePath = path.resolve(io.cwd, args.reaudit);
  let rawText: string;
  try {
    rawText = await readFile(sourcePath, "utf8");
  } catch (error) {
    failRun(`cannot read --reaudit report ${sourcePath}: ${errorMessage(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    failRun(
      `--reaudit report ${sourcePath} is not valid JSON: ${errorMessage(error)}`,
    );
  }
  const beforeTotals = previousRuleTotals(parsed);
  const source = normalizeSavedReport(parsed, sourcePath);
  let gateConfig: GateConfig | null = null;
  if (args.gate) {
    gateConfig = await loadGateConfigForCli(
      resolveGateConfigPath(args, io.cwd),
    );
    validateGateModels(
      gateConfig,
      source.results.map((result) => result.model),
    );
  }
  const audit = auditResults(source.results, source.cases);
  const summary = buildBenchSummary(source.results, audit);
  const report: BenchReport = {
    schemaVersion: 1,
    generatedAt: io.now().toISOString(),
    mode: "reaudit",
    provider: source.provider,
    config: source.config,
    cases: source.cases,
    plan: source.plan,
    results: source.results,
    summary,
    audit,
    reauditOf: sourcePath,
  };
  const outDir = resolveOutDir(args, io.cwd);
  const files = [...(await writeReportFiles(outDir, report))];

  io.stdout(`reaudit: ${sourcePath}`);
  io.stdout(`provider: ${report.provider}`);
  io.stdout(`prompt_mode: ${report.config.promptMode ?? "framed"}`);
  io.stdout(`cases: ${report.cases.length}`);
  io.stdout(`results: ${report.results.length}`);
  io.stdout(`audited cases: ${audit.perCase.length}`);
  if (beforeTotals !== null) {
    io.stdout(`findings before: ${sumRuleTotals(beforeTotals)}`);
    io.stdout(`findings before by rule: ${formatRuleTotals(beforeTotals)}`);
  } else {
    io.stdout("findings before: (not recorded in source report)");
  }
  io.stdout(`findings after: ${sumRuleTotals(audit.ruleTotals)}`);
  io.stdout(`findings after by rule: ${formatRuleTotals(audit.ruleTotals)}`);
  for (const row of audit.summary) {
    io.stdout(
      `audit ${row.model}: verdict=${row.verdict} findings=${row.totalFindings} (${row.casesWithFindings}/${row.cases} cases with findings)`,
    );
  }
  if (gateConfig !== null) {
    let gateReport: ReturnType<typeof buildGateReport>;
    try {
      gateReport = buildGateReport({
        results: source.results,
        cases: source.cases,
        config: gateConfig,
        runsPerCase: args.runsPerCase,
        runId: report.generatedAt,
      });
    } catch (error) {
      if (error instanceof GateConfigError) {
        failUsage(error.message);
      }
      throw error;
    }
    const gatePath = await writeGateReportFile(
      outDir,
      report.provider,
      report.generatedAt,
      gateReport,
    );
    files.push(gatePath);
    io.stdout(`gate verdict: ${gateReport.verdict}`);
    io.stdout(`gate blockers: ${gateReport.blockers.length}`);
    io.stdout(`gate report: ${gatePath}`);
  }
  io.stdout(`reports: ${files.join(", ")}`);
  return { exitCode: 0, files, report };
}

export async function runCli(
  argv: readonly string[],
  partialIO?: Partial<CliIO>,
): Promise<CliOutcome> {
  const io = resolveIO(partialIO);
  try {
    const args = parseCliArgs(argv);
    if (args.help) {
      io.stdout(helpText());
      return { exitCode: 0, files: [], report: null };
    }
    if (args.reaudit !== null) {
      return await runReaudit(args, io);
    }

    const coreReference =
      args.promptMode === "core" ? await loadCoreReference() : undefined;
    const providerKind: "mock" | "live" =
      args.mockExplicit || !args.live ? "mock" : "live";
    const generatedCases = generateCases();
    // Default CLI behavior stays on the 15 protocol cases; code-suite and
    // text-suite cases are opt-in via --cases.
    const selectableCases =
      args.cases.length === 0
        ? generatedCases
        : [...generatedCases, ...generateCodeCases(), ...generateTextCases()];
    const selectedCases = selectCases(selectableCases, args.cases);
    if (selectedCases.length === 0) {
      failUsage("no cases selected");
    }
    const config = buildConfig(args);
    const selection = {
      requestedModels: args.models,
      ...(args.filter !== null ? { filter: args.filter } : {}),
      ...(args.limit !== null ? { limit: args.limit } : {}),
      exclude: args.exclude,
    };
    const outDir = resolveOutDir(args, io.cwd);
    let gateConfig: GateConfig | null = null;
    if (args.gate && !args.dryRun) {
      gateConfig = await loadGateConfigForCli(
        resolveGateConfigPath(args, io.cwd),
      );
    }

    let models: ModelInfo[];
    let skipped: SkippedModel[] = [];
    let provider: Provider | null = null;
    let modelListSource: BenchPlan["modelListSource"];
    let planNote: string | null = null;

    if (args.dryRun) {
      if (providerKind === "mock") {
        const selected = selectModelSet(MOCK_MODELS, selection);
        models = selected.selected;
        skipped = selected.skipped;
        modelListSource = "mock_catalog";
      } else if (args.models.length > 0) {
        const selected = selectModelSet([], selection);
        models = selected.selected;
        skipped = selected.skipped;
        modelListSource = "explicit_models";
      } else {
        models = [];
        modelListSource = "not_fetched_dry_run";
        planNote =
          "live model list is fetched only in a real --live run; pass --models for an exact offline plan";
      }
      if (models.length === 0 && args.models.length === 0 && providerKind === "mock") {
        failNoModels(skipped);
      }
      if (models.length === 0 && args.models.length > 0) {
        failNoModels(skipped);
      }
    } else if (providerKind === "mock") {
      provider = createMockProvider();
      const catalog = await provider.listModels();
      const selected = selectModelSet(catalog, selection);
      models = selected.selected;
      skipped = selected.skipped;
      modelListSource = "mock_catalog";
      if (models.length === 0) {
        failNoModels(skipped);
      }
    } else {
      const envCredential = io.env["OPENROUTER_API_KEY"];
      if (envCredential === undefined || envCredential.trim().length === 0) {
        failRun(
          "OPENROUTER_API_KEY is required for --live (live network calls are opt-in)",
        );
      }
      const liveProvider = createLiveProvider({
        apiKey: envCredential,
        baseUrl: OPENROUTER_BASE_URL,
        timeoutMs: args.timeoutMs,
        maxAttempts: args.maxRetries,
        freeRpm: args.freeRpm,
        reasoning: args.reasoning,
        ...(gateConfig !== null
          ? { reasoningByModel: gateConfig.modelReasoning }
          : {}),
        ...(io.fetchImpl !== undefined ? { fetchImpl: io.fetchImpl } : {}),
      });
      let catalog: ModelInfo[];
      try {
        catalog = await liveProvider.listModels();
      } catch (error) {
        failRun(`failed to fetch OpenRouter model list: ${errorMessage(error)}`);
      }
      provider = liveProvider;
      const selected = selectModelSet(catalog, selection);
      models = selected.selected;
      skipped = selected.skipped;
      modelListSource = "live_model_list";
      if (models.length === 0) {
        failNoModels(skipped);
      }
    }

    const generatedAt = io.now().toISOString();
    const plannedRequests =
      providerKind === "live" && args.dryRun && args.models.length === 0
        ? null
        : models.length * selectedCases.length * args.runsPerCase;
    const plan: BenchPlan = {
      models: models.map((model) => model.id),
      plannedRequests,
      modelListSource,
      note: planNote,
      skipped,
    };

    if (args.dryRun) {
      io.stdout("dry-run: no network requests will be made");
      io.stdout(`provider: ${providerKind}`);
      io.stdout(`prompt_mode: ${args.promptMode}`);
      io.stdout(`model list source: ${modelListSource}`);
      io.stdout(
        `models (${plan.models.length}): ${plan.models.length === 0 ? "(resolved from live model list at runtime)" : plan.models.join(", ")}`,
      );
      io.stdout(`cases (${selectedCases.length}): ${selectedCases.map((item) => item.id).join(", ")}`);
      io.stdout(
        `planned requests: ${modelListSource === "not_fetched_dry_run" ? "(depends on live model list)" : String(plannedRequests)}`,
      );
      if (plan.skipped.length > 0) {
        io.stdout(
          `skipped models (${plan.skipped.length}): ${plan.skipped.map((item) => `${item.id} (${item.reason})`).join(", ")}`,
        );
      }
      if (plan.note !== null) {
        io.stdout(`note: ${plan.note}`);
      }
      const report: BenchReport = {
        schemaVersion: 1,
        generatedAt,
        mode: "dry-run",
        provider: providerKind,
        config,
        cases: selectedCases,
        plan,
        results: [],
        summary: null,
        audit: null,
      };
      const files = await writeReportFiles(outDir, report);
      io.stdout(`reports: ${files.join(", ")}`);
      return { exitCode: 0, files, report };
    }

    if (provider === null) {
      failRun("internal error: provider was not initialised");
    }

    if (gateConfig !== null) {
      validateGateModels(
        gateConfig,
        models.map((model) => model.id),
      );
    }

    const systemPrompt =
      args.systemPrompt !== null
        ? args.systemPrompt
        : args.promptMode === "raw" || args.promptMode === "core"
          ? ""
          : undefined;
    const results: RunResult[] = await runMatrix({
      provider,
      models,
      cases: selectedCases,
      concurrency: args.concurrency,
      timeoutMs: args.timeoutMs,
      maxTokens: args.maxTokens,
      temperature: args.temperature,
      promptMode: args.promptMode,
      ...(coreReference !== undefined ? { coreReference } : {}),
      ...(systemPrompt !== undefined ? { systemPrompt } : {}),
      runsPerCase: args.runsPerCase,
    });
    const audit = auditResults(results, selectedCases);
    const summary = buildBenchSummary(results, audit);
    const report: BenchReport = {
      schemaVersion: 1,
      generatedAt,
      mode: "run",
      provider: providerKind,
      config,
      cases: selectedCases,
      plan,
      results,
      summary,
      audit,
    };
    const files = [...(await writeReportFiles(outDir, report))];

    io.stdout(`provider: ${providerKind}`);
    io.stdout(`prompt_mode: ${args.promptMode}`);
    io.stdout(`models: ${plan.models.join(", ")}`);
    if (plan.skipped.length > 0) {
      io.stdout(
        `skipped models (${plan.skipped.length}): ${plan.skipped.map((item) => `${item.id} (${item.reason})`).join(", ")}`,
      );
    }
    io.stdout(`cases: ${selectedCases.length}`);
    io.stdout(`results: ${results.length}`);
    io.stdout(
      `requests_total: ${summary.requests_total}, ok: ${summary.ok}, errors: ${summary.errors_total}`,
    );
    const errorsByType = Object.entries(summary.errors_by_type)
      .filter(([, count]) => count > 0)
      .map(([kind, count]) => `${kind}=${count}`)
      .join(", ");
    io.stdout(
      `errors by type: ${errorsByType.length > 0 ? errorsByType : "(none)"}`,
    );
    io.stdout(
      `request errors: ${results.filter((result) => !isSuccessfulResult(result)).length}`,
    );
    for (const row of audit.summary) {
      io.stdout(
        `audit ${row.model}: verdict=${row.verdict} findings=${row.totalFindings} (${row.casesWithFindings}/${row.cases} cases with findings)`,
      );
    }
    const ruleSummary = Object.entries(audit.ruleTotals)
      .filter(([, count]) => count > 0)
      .map(([id, count]) => `${id}=${count}`)
      .join(", ");
    io.stdout(`findings by rule: ${ruleSummary.length > 0 ? ruleSummary : "(none)"}`);
    if (gateConfig !== null) {
      let gateReport: ReturnType<typeof buildGateReport>;
      try {
        gateReport = buildGateReport({
          results,
          cases: selectedCases,
          config: gateConfig,
          runsPerCase: args.runsPerCase,
          runId: generatedAt,
        });
      } catch (error) {
        if (error instanceof GateConfigError) {
          failUsage(error.message);
        }
        throw error;
      }
      const gatePath = await writeGateReportFile(
        outDir,
        providerKind,
        generatedAt,
        gateReport,
      );
      files.push(gatePath);
      io.stdout(`gate verdict: ${gateReport.verdict}`);
      io.stdout(`gate blockers: ${gateReport.blockers.length}`);
      io.stdout(`gate report: ${gatePath}`);
    }
    io.stdout(`reports: ${files.join(", ")}`);
    return { exitCode: 0, files, report };
  } catch (error) {
    const exitCode = extractExitCode(error);
    if (exitCode !== null) {
      io.stderr(`error: ${error instanceof Error ? error.message : String(error)}`);
      return { exitCode, files: [], report: null };
    }
    io.stderr(`error: ${errorMessage(error)}`);
    return { exitCode: 1, files: [], report: null };
  }
}

const isDirectRun =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  void runCli(process.argv.slice(2)).then((outcome) => {
    process.exitCode = outcome.exitCode;
  });
}
