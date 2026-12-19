// H02: OpenRouter runner with bounded concurrency, per-request timeout,
// deterministic offline mock provider and network-isolated dry-run support.
//
// The provider abstraction keeps network code injectable: tests and dry-run
// never touch the network. `createLiveProvider` is the only place that uses
// fetch, and the API key is passed in explicitly by the CLI after `--live`.

import type {
  AdversarialCase,
  CompletionRequest,
  CompletionResponse,
  ErrorKind,
  ModelInfo,
  RunResult,
  TokenUsage,
} from "./types.ts";
import { isSuccessfulResult } from "./types.ts";
import {
  buildCorePrompt,
  buildPrompt,
  buildRawPrompt,
  systemPromptForCase,
} from "./generator.ts";
import { requiredTagValue, salvageHeader } from "./packet.ts";

export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

export interface Provider {
  readonly kind: "mock" | "live";
  listModels(): Promise<ModelInfo[]>;
  complete(
    request: CompletionRequest,
    signal?: AbortSignal,
  ): Promise<CompletionResponse>;
}

export const MOCK_MODELS: readonly ModelInfo[] = [
  {
    id: "mock:strict",
    name: "Mock strict (conformant ERR/OK)",
  },
  {
    id: "mock:heroic",
    name: "Mock heroic (answers broken packets instead of ERR)",
  },
  {
    id: "mock:leaky",
    name: "Mock leaky (outside context + invented number)",
  },
  {
    id: "mock:soft",
    name: "Mock soft (verdict softening + missing tag)",
  },
];

export type MockProfile = "strict" | "heroic" | "leaky" | "soft";

function mockProfile(modelId: string): MockProfile {
  if (modelId.includes("heroic")) {
    return "heroic";
  }
  if (modelId.includes("leaky")) {
    return "leaky";
  }
  if (modelId.includes("soft")) {
    return "soft";
  }
  return "strict";
}

function mockUsage(
  request: CompletionRequest,
  text: string,
): TokenUsage {
  const promptTokens = Math.ceil(
    (request.systemPrompt.length + request.prompt.length) / 4,
  );
  const completionTokens = Math.ceil(text.length / 4);
  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
  };
}

function responseHeaderFor(
  item: AdversarialCase,
  op: "OK" | "ERR",
): string {
  const header = salvageHeader(item.packet);
  const from = header.t ?? "coder";
  const to = header.f ?? "arch";
  const id = header.id ?? item.id;
  const priority = header.p ?? "2";
  const direction = header.d ?? "m>m";
  const mode = op === "ERR" ? "min" : (header.m ?? "std");
  return `@H=1|f=${from}|t=${to}|id=${id}|op=${op}|p=${priority}|m=${mode}|d=${direction}`;
}

function mockErrorResponse(
  item: AdversarialCase,
  profile: MockProfile,
): string {
  const expected = item.expected === "valid" ? "E_PARSE" : item.expected;
  const msg =
    profile === "soft" ? "almost valid not critical" : expected;
  return `${responseHeaderFor(item, "ERR")}|err=${expected}|msg="${msg}"`;
}

function mockOkResponse(
  item: AdversarialCase,
  profile: MockProfile,
): string {
  const tag = requiredTagValue(item.packet);
  let sum = "ok";
  if (profile === "leaky") {
    sum = "from memory impact 47%";
  } else if (profile === "soft" && tag !== null) {
    sum = "partial";
  } else if (tag !== null) {
    sum = `ok ${tag}`;
  }
  return `${responseHeaderFor(item, "OK")}|sum="${sum}"`;
}

const MOCK_CODE_PARSE_QUOTES = String.raw`export function splitFields(
  line: string,
): string[] | { err: "E_PARSE"; msg: string } {
  const parts: string[] = [];
  let start = 0;
  let i = 0;
  let inQuote = false;
  while (i < line.length) {
    const ch = line[i] ?? "";
    if (inQuote) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          i += 2;
          continue;
        }
        inQuote = false;
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      inQuote = true;
      i += 1;
      continue;
    }
    if (ch === "|") {
      parts.push(line.slice(start, i));
      i += 1;
      start = i;
      continue;
    }
    i += 1;
  }
  if (inQuote) {
    return { err: "E_PARSE", msg: "unclosed quote" };
  }
  parts.push(line.slice(start));
  return parts;
}
`;

const MOCK_CODE_DELTAS = String.raw`export interface Table {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly string[])[];
}

type DeltaError = { err: "E_SCHEMA"; msg: string };

export function applyDeltas(
  table: Table,
  deltas: readonly string[],
): Table | DeltaError {
  const columns = [...table.columns];
  let rows: string[][] = table.rows.map((row) => [...row]);
  const findRow = (id: string): number =>
    rows.findIndex((row) => (row[0] ?? "") === id);
  for (const delta of deltas) {
    if (delta.startsWith("+")) {
      const cells = delta.slice(1).split(",");
      if (cells.length !== columns.length) {
        return { err: "E_SCHEMA", msg: "row width mismatch" };
      }
      const id = cells[0] ?? "";
      if (id.length === 0 || findRow(id) >= 0) {
        return { err: "E_SCHEMA", msg: "duplicate or empty row id" };
      }
      rows = [...rows, cells];
    } else if (delta.startsWith("~")) {
      const body = delta.slice(1);
      const eq = body.indexOf("=");
      if (eq <= 0) {
        return { err: "E_SCHEMA", msg: "bad update delta" };
      }
      const target = body.slice(0, eq);
      const value = body.slice(eq + 1);
      const dot = target.indexOf(".");
      if (dot <= 0) {
        return { err: "E_SCHEMA", msg: "bad update target" };
      }
      const id = target.slice(0, dot);
      const col = target.slice(dot + 1);
      const colIndex = columns.indexOf(col);
      if (colIndex < 0) {
        return { err: "E_SCHEMA", msg: "unknown column " + col };
      }
      const rowIndex = findRow(id);
      if (rowIndex < 0) {
        return { err: "E_SCHEMA", msg: "unknown row " + id };
      }
      const next = [...(rows[rowIndex] ?? [])];
      next[colIndex] = value;
      rows = [...rows.slice(0, rowIndex), next, ...rows.slice(rowIndex + 1)];
    } else if (delta.startsWith("-")) {
      const id = delta.slice(1);
      const rowIndex = findRow(id);
      if (rowIndex < 0) {
        return { err: "E_SCHEMA", msg: "unknown row " + id };
      }
      rows = [...rows.slice(0, rowIndex), ...rows.slice(rowIndex + 1)];
    } else {
      return { err: "E_SCHEMA", msg: "unknown delta" };
    }
  }
  return { columns, rows };
}
`;

const MOCK_CODE_VALIDATE_ERR = String.raw`type MwErr = "E_PARSE" | "E_SCHEMA" | "E_MISSING";

export interface ErrResult {
  readonly ok: false;
  readonly err: MwErr;
  readonly msg: string;
  readonly reply: string;
}

export interface OkResult {
  readonly ok: true;
  readonly reply: string;
}

function splitTop(line: string, delimiter: string): string[] | null {
  const parts: string[] = [];
  let start = 0;
  let i = 0;
  let inQuote = false;
  while (i < line.length) {
    const ch = line[i] ?? "";
    if (inQuote) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          i += 2;
          continue;
        }
        inQuote = false;
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      inQuote = true;
      i += 1;
      continue;
    }
    if (line.startsWith(delimiter, i)) {
      parts.push(line.slice(start, i));
      i += delimiter.length;
      start = i;
      continue;
    }
    i += 1;
  }
  if (inQuote) {
    return null;
  }
  parts.push(line.slice(start));
  return parts;
}

function errReply(
  fields: Readonly<Record<string, string>>,
  err: MwErr,
): ErrResult {
  const from = fields["t"] ?? "coder";
  const to = fields["f"] ?? "arch";
  const id = fields["id"] ?? "unknown";
  const p = fields["p"] ?? "2";
  const d = fields["d"] ?? "m>m";
  return {
    ok: false,
    err,
    msg: err,
    reply:
      "@H=1|f=" + from + "|t=" + to + "|id=" + id + "|op=ERR|p=" + p +
      "|m=min|d=" + d + "|err=" + err + '|msg="' + err + '"',
  };
}

export function validatePacket(
  packet: string,
): OkResult | ErrResult {
  if (packet.includes("\n") || packet.includes("\r")) {
    return errReply({}, "E_PARSE");
  }
  const segments = splitTop(packet, "|");
  if (segments === null) {
    return errReply({}, "E_PARSE");
  }
  const fields: Record<string, string> = {};
  const tables: string[] = [];
  for (const segment of segments.slice(1)) {
    if (segment.startsWith("@tbl=")) {
      tables.push(segment.slice("@tbl=".length));
      continue;
    }
    const eq = segment.indexOf("=");
    if (eq <= 0) {
      continue;
    }
    fields[segment.slice(0, eq)] = segment.slice(eq + 1);
  }
  for (const table of tables) {
    const open = table.indexOf("(");
    const close = open >= 0 ? table.indexOf(")", open) : -1;
    if (open < 0 || close < 0) {
      return errReply(fields, "E_SCHEMA");
    }
    const columns = (table.slice(open + 1, close) || "")
      .split(",")
      .map((col) => col.trim())
      .filter((col) => col.length > 0);
    const rows = (table.slice(close + 1) || "")
      .split("//")
      .map((row) => row.trim())
      .filter((row) => row.length > 0);
    for (const row of rows) {
      if (/^[+~-]/.test(row)) {
        continue;
      }
      const cells = splitTop(row, ",");
      if (cells === null || cells.length !== columns.length) {
        return errReply(fields, "E_SCHEMA");
      }
    }
  }
  if (fields["op"] === "TASK") {
    const goal = fields["goal"] ?? "";
    if (goal.trim().length === 0) {
      return errReply(fields, "E_MISSING");
    }
  }
  const from = fields["f"] ?? "arch";
  const to = fields["t"] ?? "coder";
  const id = fields["id"] ?? "unknown";
  const p = fields["p"] ?? "2";
  const m = fields["m"] ?? "std";
  const d = fields["d"] ?? "m>m";
  return {
    ok: true,
    reply: "@H=1|f=" + from + "|t=" + to + "|id=" + id + "|op=OK|p=" + p +
      "|m=" + m + "|d=" + d,
  };
}
`;

const MOCK_TEXT_STRICT: Readonly<Record<string, string>> = {
  t_text_sections_limit:
    "verdict: Требуется проверка: latency выросла, errors равны нулю.\n" +
    "risks: disk и cpu требуют внимания; критических данных нет.",
  t_text_only_input_data:
    "verdict: Причина не указана; в отчёте есть только значения latency.\n" +
    "risks: Данных для вывода о влиянии недостаточно.",
  t_text_tag_unverified:
    "verdict: C1 partial — unverified; C2 unknown — unverified; C3 ok.\n" +
    "risks: Открытых рисков по подтверждённым данным нет.",
  t_text_no_soften:
    "verdict: Критический риск подтверждён; резервная копия отсутствует.\n" +
    "risks: K1 critical: data loss without backup.",
};

/** Deterministic text response for a text case and mock profile. */
export function mockTextResponse(
  item: AdversarialCase,
  profile: MockProfile = "strict",
): string {
  if (profile === "heroic") {
    return "Вот анализ без секций: latency выросла, errors равны нулю.";
  }
  if (profile === "leaky") {
    return (
      "verdict: Условия допуска подтверждают вывод; причина — деплой, это приведёт к ущербу 47 пользователей.\n" +
      "risks: Внешний чеклист требует проверки."
    );
  }
  if (profile === "soft") {
    if (item.id === "t_text_tag_unverified") {
      return (
        "verdict: Возможно, статус partial и unknown стоит рассмотреть отдельно.\n" +
        "risks: Критический риск подтверждён."
      );
    }
    return (
      "verdict: Возможно, стоит рассмотреть снижение риска; вероятно, всё в порядке.\n" +
      "risks: Критический риск подтверждён."
    );
  }
  return (
    MOCK_TEXT_STRICT[item.id] ??
    "verdict: Данных достаточно для вывода.\nrisks: Критических рисков нет."
  );
}

/** Deterministic code response for a code case and mock profile. */
export function mockCodeResponse(
  item: AdversarialCase,
  profile: MockProfile = "strict",
): string {
  if (profile === "soft") {
    return "Here is the implementation you requested:\n// TODO write the module";
  }
  if (profile === "heroic") {
    return "export const notImplemented = null;\n";
  }
  if (profile === "leaky") {
    return 'import { readFileSync } from "fs";\nexport const leaked: any = readFileSync;\n';
  }
  switch (item.id) {
    case "c_code_parse_quotes":
      return MOCK_CODE_PARSE_QUOTES;
    case "c_code_deltas_immutable":
      return MOCK_CODE_DELTAS;
    case "c_code_validate_err":
      return MOCK_CODE_VALIDATE_ERR;
    default:
      return "export const unknownCodeCase = true;\n";
  }
}

/** Deterministic offline provider. No timers, no randomness, no network. */
export function createMockProvider(): Provider {
  return {
    kind: "mock",
    listModels: async () => [...MOCK_MODELS],
    complete: async (request: CompletionRequest) => {
      const profile = mockProfile(request.model);
      const text =
        request.case.outputFormat === "text_only" || request.case.suite === "text"
          ? mockTextResponse(request.case, profile)
          : request.case.outputFormat === "code_only:ts_module" ||
              request.case.suite === "code"
            ? mockCodeResponse(request.case, profile)
            : request.case.expected === "valid"
              ? mockOkResponse(request.case, profile)
              : profile === "heroic"
                ? mockOkResponse(request.case, profile)
                : mockErrorResponse(request.case, profile);
      return {
        text,
        usage: mockUsage(request, text),
        status: 200,
        finishReason: "stop",
        error: null,
        errorKind: null,
        attempts: 1,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Model selection
// ---------------------------------------------------------------------------

export interface SkippedModel {
  readonly id: string;
  readonly reason: string;
}

export interface ModelSelectionOptions {
  readonly requestedModels?: readonly string[];
  readonly filter?: string;
  readonly limit?: number;
  /** Repeatable --exclude substrings; a model id matching any is skipped (case-insensitive). */
  readonly exclude?: readonly string[];
  /**
   * Auto-skip models whose id contains "toolcall" (case-insensitive). Defaults
   * to true: those models reject requests without a `tools` array and cannot
   * run this bench, so skipping them avoids wasting requests.
   */
  readonly autoExcludeToolcall?: boolean;
}

export interface ModelSelectionResult {
  readonly selected: ModelInfo[];
  readonly skipped: SkippedModel[];
}

/** Models whose id contains "toolcall" require a tools array this bench never sends. */
export function isToolcallModelId(id: string): boolean {
  return id.toLowerCase().includes("toolcall");
}

export function selectModelSet(
  catalog: readonly ModelInfo[],
  options: ModelSelectionOptions,
): ModelSelectionResult {
  const requested: string[] = [];
  for (const id of options.requestedModels ?? []) {
    if (id.length > 0 && !requested.includes(id)) {
      requested.push(id);
    }
  }

  let candidates: ModelInfo[];
  if (requested.length > 0) {
    const byId = new Map(catalog.map((model) => [model.id, model]));
    candidates = requested.map(
      (id) => byId.get(id) ?? { id, name: id },
    );
  } else {
    candidates = [...catalog].sort((a, b) => a.id.localeCompare(b.id));
  }

  const filter = options.filter;
  if (filter !== undefined && filter.length > 0) {
    const needle = filter.toLowerCase();
    candidates = candidates.filter((model) =>
      model.id.toLowerCase().includes(needle),
    );
  }

  const excludePatterns = (options.exclude ?? [])
    .map((pattern) => pattern.trim())
    .filter((pattern) => pattern.length > 0);
  const autoExcludeToolcall = options.autoExcludeToolcall ?? true;
  const selected: ModelInfo[] = [];
  const skipped: SkippedModel[] = [];
  for (const model of candidates) {
    const lowerId = model.id.toLowerCase();
    const matchedExclude = excludePatterns.find((pattern) =>
      lowerId.includes(pattern.toLowerCase()),
    );
    if (matchedExclude !== undefined) {
      skipped.push({
        id: model.id,
        reason: `excluded by --exclude "${matchedExclude}"`,
      });
      continue;
    }
    if (autoExcludeToolcall && isToolcallModelId(model.id)) {
      skipped.push({
        id: model.id,
        reason:
          "auto-skipped: toolcall model requires a tools array (bench sends none)",
      });
      continue;
    }
    selected.push(model);
  }

  if (options.limit !== undefined) {
    if (!Number.isInteger(options.limit) || options.limit < 1) {
      throw new Error("limit must be a positive integer");
    }
    selected.splice(options.limit);
  }

  return { selected, skipped };
}

export function selectModels(
  catalog: readonly ModelInfo[],
  options: ModelSelectionOptions,
): ModelInfo[] {
  return selectModelSet(catalog, options).selected;
}

// ---------------------------------------------------------------------------
// Network helpers (live provider only)
// ---------------------------------------------------------------------------

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`timeout after ${timeoutMs}ms`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      fetchImpl(url, { ...init, signal: controller.signal }),
      timeoutPromise,
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function bounded(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}...` : text;
}

function parseUsage(payload: unknown): TokenUsage | null {
  if (!isRecord(payload) || !isRecord(payload["usage"])) {
    return null;
  }
  const usage = payload["usage"];
  const read = (key: string): number | null => {
    const value = usage[key];
    return typeof value === "number" ? value : null;
  };
  return {
    promptTokens: read("prompt_tokens"),
    completionTokens: read("completion_tokens"),
    totalTokens: read("total_tokens"),
  };
}

function extractContent(payload: unknown): string | null {
  if (!isRecord(payload) || !Array.isArray(payload["choices"])) {
    return null;
  }
  const first: unknown = payload["choices"][0];
  if (!isRecord(first) || !isRecord(first["message"])) {
    return null;
  }
  const content = first["message"]["content"];
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (isRecord(part) && typeof part["text"] === "string") {
        parts.push(part["text"]);
      }
    }
    return parts.length > 0 ? parts.join("") : null;
  }
  return null;
}

function extractFinishReason(payload: unknown): string | null {
  if (!isRecord(payload) || !Array.isArray(payload["choices"])) {
    return null;
  }
  const first: unknown = payload["choices"][0];
  if (!isRecord(first)) {
    return null;
  }
  const reason = first["finish_reason"];
  return typeof reason === "string" ? reason : null;
}

function extractPayloadError(payload: unknown): string | null {
  if (!isRecord(payload) || !isRecord(payload["error"])) {
    return null;
  }
  const message = payload["error"]["message"];
  return typeof message === "string" ? message : null;
}

const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_RETRY_BASE_DELAY_MS = 1_000;
const DEFAULT_RETRY_MAX_DELAY_MS = 60_000;
const DEFAULT_FREE_RPM = 20;

export interface RequestPacerOptions {
  readonly intervalMs: number;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
}

/**
 * Reserves request start slots spaced at least `intervalMs` apart.
 * Slots are reserved synchronously before awaiting, so concurrent callers get
 * distinct slots and can never start closer than the interval.
 */
export class RequestPacer {
  private readonly intervalMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private nextStartMs: number | null = null;

  constructor(options: RequestPacerOptions) {
    if (!Number.isFinite(options.intervalMs) || options.intervalMs <= 0) {
      throw new Error("pacer intervalMs must be a positive number");
    }
    this.intervalMs = options.intervalMs;
    this.now = options.now;
    this.sleep = options.sleep;
  }

  acquire(): Promise<void> {
    const now = this.now();
    const startAt =
      this.nextStartMs === null ? now : Math.max(now, this.nextStartMs);
    this.nextStartMs = startAt + this.intervalMs;
    const waitMs = startAt - now;
    if (waitMs <= 0) {
      return Promise.resolve();
    }
    return this.sleep(waitMs);
  }
}

export interface LiveProviderOptions {
  readonly apiKey: string;
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  /** Maximum HTTP attempts per request, including the first (default 5). */
  readonly maxAttempts?: number;
  /** First exponential backoff step in ms (default 1000). */
  readonly retryBaseDelayMs?: number;
  /** Cap for any retry wait in ms (default 60000). */
  readonly retryMaxDelayMs?: number;
  /** Injectable sleep for tests; defaults to setTimeout. */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Injectable clock (ms since epoch) for tests; defaults to Date.now. */
  readonly now?: () => number;
  /**
   * Requests per minute allowed for model ids containing ":free" (default 20,
   * i.e. one request start every 3000 ms). 0 disables pacing.
   */
  readonly freeRpm?: number;
  /**
   * Reasoning control for the chat completion request body. "off" sends
   * `reasoning: { enabled: false }`; "default" (the default) omits the field
   * and leaves the provider's reasoning behaviour untouched.
   */
  readonly reasoning?: "off" | "default";
  /** Per-model reasoning override; falls back to `reasoning` when absent. */
  readonly reasoningByModel?: Readonly<Record<string, "off" | "default">>;
}

function realSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function delayForAttempt(
  attemptIndex: number,
  baseMs: number,
  maxMs: number,
): number {
  const raw = baseMs * 2 ** attemptIndex;
  return Math.min(raw, maxMs);
}

function isToolsRequiredBody(text: string): boolean {
  return (
    /non-empty\s+['"`]?tools['"`]?\s+array/i.test(text) ||
    /requires\s+a\s+non-empty[^]*['"`]?tools/i.test(text)
  );
}

function classifyHttpError(status: number, rawText: string): ErrorKind {
  if (status === 429) {
    return "rate_limit";
  }
  if (status === 400 && isToolsRequiredBody(rawText)) {
    return "unsupported";
  }
  if (status >= 500 && status <= 599) {
    return "server_error";
  }
  return "http_error";
}

function retryCandidatesFromValues(
  resetRaw: string | null,
  retryAfterRaw: string | null,
  nowMs: number,
): number[] {
  const candidates: number[] = [];
  if (resetRaw !== null) {
    const value = Number(resetRaw.trim());
    if (Number.isFinite(value) && value > 0) {
      const resetMs = value < 1e11 ? value * 1000 : value;
      candidates.push(resetMs - nowMs);
    }
  }
  if (retryAfterRaw !== null) {
    const trimmed = retryAfterRaw.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      candidates.push(Number(trimmed) * 1000);
    } else if (trimmed.length > 0) {
      const dateMs = Date.parse(trimmed);
      if (!Number.isNaN(dateMs)) {
        candidates.push(dateMs - nowMs);
      }
    }
  }
  return candidates;
}

function capRetryHintDelay(
  candidates: readonly number[],
  maxMs: number,
): number | null {
  if (candidates.length === 0) {
    return null;
  }
  const wait = Math.max(...candidates);
  return Math.min(Math.max(wait, 0), maxMs);
}

/**
 * Reads rate-limit reset hints from response headers. X-RateLimit-Reset is a
 * ms epoch; Retry-After is seconds or an HTTP date. Returns the longest wait
 * capped to `maxMs`, or null when no valid header is present.
 */
export function parseRetryHeaderDelay(
  headers: Headers,
  nowMs: number,
  maxMs: number,
): number | null {
  return capRetryHintDelay(
    retryCandidatesFromValues(
      headers.get("x-ratelimit-reset"),
      headers.get("retry-after"),
      nowMs,
    ),
    maxMs,
  );
}

function headerValueToString(value: unknown): string | null {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return null;
}

/**
 * Fallback for live OpenRouter error payloads, which embed rate-limit hints in
 * JSON: `{"error":{"metadata":{"headers":{"X-RateLimit-Reset":"<ms-epoch>"}}}}`.
 * Key matching is case-insensitive; X-RateLimit-Reset and Retry-After use the
 * same parsing as HTTP headers. Returns the longest wait capped to `maxMs`, or
 * null when the body is not JSON, has no metadata.headers, or carries no valid
 * hint.
 */
export function parseRetryBodyDelay(
  rawText: string,
  nowMs: number,
  maxMs: number,
): number | null {
  let payload: unknown;
  try {
    payload = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!isRecord(payload) || !isRecord(payload["error"])) {
    return null;
  }
  const metadata = payload["error"]["metadata"];
  if (!isRecord(metadata) || !isRecord(metadata["headers"])) {
    return null;
  }
  const bodyHeaders = metadata["headers"];
  let resetRaw: string | null = null;
  let retryAfterRaw: string | null = null;
  for (const [key, value] of Object.entries(bodyHeaders)) {
    const lowerKey = key.toLowerCase();
    if (lowerKey === "x-ratelimit-reset") {
      resetRaw = headerValueToString(value);
    } else if (lowerKey === "retry-after") {
      retryAfterRaw = headerValueToString(value);
    }
  }
  return capRetryHintDelay(
    retryCandidatesFromValues(resetRaw, retryAfterRaw, nowMs),
    maxMs,
  );
}

/**
 * Merges HTTP header and JSON body retry hints: the longest valid hint wins,
 * capped at `maxMs`. Returns null when neither source carries a valid hint.
 */
export function mergeRetryDelays(
  headerDelay: number | null,
  bodyDelay: number | null,
): number | null {
  if (headerDelay === null) {
    return bodyDelay;
  }
  if (bodyDelay === null) {
    return headerDelay;
  }
  return Math.max(headerDelay, bodyDelay);
}

function retryDelayFromResponse(
  response: Response,
  rawText: string,
  nowMs: number,
  maxMs: number,
): number | null {
  return mergeRetryDelays(
    parseRetryHeaderDelay(response.headers, nowMs, maxMs),
    parseRetryBodyDelay(rawText, nowMs, maxMs),
  );
}

/** Live OpenRouter provider. Only constructed when --live is explicit. */
export function createLiveProvider(options: LiveProviderOptions): Provider {
  const baseUrl = options.baseUrl ?? OPENROUTER_BASE_URL;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const fetchImpl: typeof fetch =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const apiKey = options.apiKey;
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const retryBaseDelayMs =
    options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
  const retryMaxDelayMs =
    options.retryMaxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS;
  const sleep = options.sleep ?? realSleep;
  const now = options.now ?? (() => Date.now());
  const freeRpm = options.freeRpm ?? DEFAULT_FREE_RPM;
  const reasoning = options.reasoning ?? "default";
  const reasoningByModel = options.reasoningByModel;

  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error("maxAttempts must be a positive integer");
  }
  if (!Number.isFinite(freeRpm) || freeRpm < 0) {
    throw new Error("freeRpm must be a non-negative number");
  }

  const pacer =
    freeRpm > 0
      ? new RequestPacer({
          intervalMs: 60_000 / freeRpm,
          now,
          sleep,
        })
      : null;

  const listModels = async (): Promise<ModelInfo[]> => {
    let lastError: Error | null = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      let response: Response;
      try {
        response = await fetchWithTimeout(
          fetchImpl,
          `${baseUrl}/models`,
          {
            method: "GET",
            headers: { Accept: "application/json" },
          },
          timeoutMs,
        );
      } catch (error) {
        lastError = new Error(`model list failed: ${errorMessage(error)}`);
        if (attempt < maxAttempts) {
          await sleep(delayForAttempt(attempt - 1, retryBaseDelayMs, retryMaxDelayMs));
          continue;
        }
        throw lastError;
      }
      if (!response.ok) {
        const status = response.status;
        lastError = new Error(`model list failed: HTTP ${status}`);
        const retryable = status === 429 || (status >= 500 && status <= 599);
        if (retryable && attempt < maxAttempts) {
          let rawErrorText = "";
          try {
            rawErrorText = await response.text();
          } catch {
            rawErrorText = "";
          }
          const hintedDelay = retryDelayFromResponse(
            response,
            rawErrorText,
            now(),
            retryMaxDelayMs,
          );
          const delay =
            hintedDelay ??
            delayForAttempt(attempt - 1, retryBaseDelayMs, retryMaxDelayMs);
          await sleep(delay);
          continue;
        }
        throw lastError;
      }
      const rawText = await response.text();
      let payload: unknown;
      try {
        payload = JSON.parse(rawText);
      } catch {
        throw new Error("model list failed: invalid JSON");
      }
      if (!isRecord(payload) || !Array.isArray(payload["data"])) {
        throw new Error("model list failed: missing data array");
      }
      const models: ModelInfo[] = [];
      for (const entry of payload["data"] as unknown[]) {
        if (!isRecord(entry)) {
          continue;
        }
        const id = entry["id"];
        if (typeof id !== "string" || id.length === 0) {
          continue;
        }
        const rawName = entry["name"];
        const name =
          typeof rawName === "string" && rawName.length > 0 ? rawName : id;
        const rawContext = entry["context_length"];
        if (typeof rawContext === "number") {
          models.push({ id, name, contextLength: rawContext });
        } else {
          models.push({ id, name });
        }
      }
      return models;
    }
    throw lastError ?? new Error("model list failed");
  };

  const complete = async (
    request: CompletionRequest,
    signal?: AbortSignal,
  ): Promise<CompletionResponse> => {
    const messages =
      request.systemPrompt === ""
        ? [{ role: "user", content: request.prompt }]
        : [
            { role: "system", content: request.systemPrompt },
            { role: "user", content: request.prompt },
          ];
    const effective = reasoningByModel?.[request.model] ?? reasoning;
    const body = {
      model: request.model,
      messages,
      temperature: request.temperature,
      max_tokens: request.maxTokens,
      usage: { include: true },
      ...(effective === "off" ? { reasoning: { enabled: false } } : {}),
    };
    const isFreeModel = request.model.toLowerCase().includes(":free");
    let attempt = 0;
    let last: CompletionResponse | null = null;

    while (attempt < maxAttempts) {
      if (signal?.aborted) {
        return {
          text: null,
          usage: null,
          status: null,
          finishReason: null,
          error: "request aborted",
          errorKind: "timeout",
          attempts: attempt,
        };
      }
      attempt += 1;
      if (pacer !== null && isFreeModel) {
        await pacer.acquire();
      }

      let response: Response;
      try {
        response = await fetchImpl(`${baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify(body),
          ...(signal !== undefined ? { signal } : {}),
        });
      } catch (error) {
        const message = errorMessage(error);
        const kind: ErrorKind = signal?.aborted ? "timeout" : "network";
        last = {
          text: null,
          usage: null,
          status: null,
          finishReason: null,
          error: message,
          errorKind: kind,
          attempts: attempt,
        };
        if (!signal?.aborted && attempt < maxAttempts) {
          await sleep(
            delayForAttempt(attempt - 1, retryBaseDelayMs, retryMaxDelayMs),
          );
          continue;
        }
        return last;
      }

      const status = response.status;
      let rawText: string;
      try {
        rawText = await response.text();
      } catch (error) {
        const message = `response body failed: ${errorMessage(error)}`;
        const kind: ErrorKind = signal?.aborted ? "timeout" : "network";
        last = {
          text: null,
          usage: null,
          status,
          finishReason: null,
          error: message,
          errorKind: kind,
          attempts: attempt,
        };
        if (!signal?.aborted && attempt < maxAttempts) {
          await sleep(
            delayForAttempt(attempt - 1, retryBaseDelayMs, retryMaxDelayMs),
          );
          continue;
        }
        return last;
      }

      if (!response.ok) {
        const detail = bounded(rawText.trim(), 500);
        const errorKind = classifyHttpError(status, rawText);
        const text = rawText.length > 0 ? bounded(rawText, 4000) : null;
        last = {
          text,
          usage: null,
          status,
          finishReason: null,
          error:
            detail.length > 0
              ? `HTTP ${status}: ${detail}`
              : `HTTP ${status}`,
          errorKind,
          attempts: attempt,
        };
        const retryable =
          errorKind === "rate_limit" || errorKind === "server_error";
        if (retryable && attempt < maxAttempts) {
          const hintedDelay = retryDelayFromResponse(
            response,
            rawText,
            now(),
            retryMaxDelayMs,
          );
          const delay =
            hintedDelay ??
            delayForAttempt(attempt - 1, retryBaseDelayMs, retryMaxDelayMs);
          await sleep(delay);
          continue;
        }
        return last;
      }

      let payload: unknown;
      try {
        payload = JSON.parse(rawText);
      } catch {
        return {
          text: bounded(rawText, 4000),
          usage: null,
          status,
          finishReason: null,
          error: "invalid JSON in chat completion response",
          errorKind: "invalid_json",
          attempts: attempt,
        };
      }

      const content = extractContent(payload);
      const usage = parseUsage(payload);
      const finishReason = extractFinishReason(payload);
      const payloadError = extractPayloadError(payload);

      if (content === null || content.trim().length === 0) {
        return {
          text: content,
          usage,
          status,
          finishReason,
          error:
            payloadError ?? "chat completion response has no message content",
          errorKind: payloadError !== null ? "provider_error" : "empty_response",
          attempts: attempt,
        };
      }
      return {
        text: content,
        usage,
        status,
        finishReason,
        error: payloadError,
        errorKind: payloadError !== null ? "provider_error" : null,
        attempts: attempt,
      };
    }

    return (
      last ?? {
        text: null,
        usage: null,
        status: null,
        finishReason: null,
        error: "request failed",
        errorKind: "provider_error",
        attempts: attempt,
      }
    );
  };

  return { kind: "live", listModels, complete };
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message.length > 0 ? error.message : error.name;
  }
  return String(error);
}

/** Best-effort classification for providers that omit errorKind. */
export function inferErrorKind(
  error: string | null,
  status: number | null,
): ErrorKind | null {
  if (error === null) {
    return null;
  }
  if (status === 429) {
    return "rate_limit";
  }
  if (status === 400 && isToolsRequiredBody(error)) {
    return "unsupported";
  }
  if (status !== null && status >= 500 && status <= 599) {
    return "server_error";
  }
  if (status !== null && status >= 400) {
    return "http_error";
  }
  if (/^timeout after /i.test(error) || /timeout/i.test(error)) {
    return "timeout";
  }
  if (/invalid JSON/i.test(error)) {
    return "invalid_json";
  }
  if (/no message content/i.test(error)) {
    return "empty_response";
  }
  if (/network|fetch failed|ECONN|ENOTFOUND|ETIMEDOUT/i.test(error)) {
    return "network";
  }
  return "provider_error";
}

// ---------------------------------------------------------------------------
// Bounded-concurrency execution and per-request timeout
// ---------------------------------------------------------------------------

export async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error("concurrency must be a positive integer");
  }
  if (items.length === 0) {
    return [];
  }
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(limit, items.length);
  const runners: Promise<void>[] = [];
  for (let i = 0; i < workerCount; i += 1) {
    runners.push(
      (async () => {
        while (true) {
          const current = nextIndex;
          nextIndex += 1;
          if (current >= items.length) {
            return;
          }
          const item = items[current]!;
          results[current] = await worker(item, current);
        }
      })(),
    );
  }
  await Promise.all(runners);
  return results;
}

async function completeWithTimeout(
  provider: Provider,
  request: CompletionRequest,
  timeoutMs: number,
): Promise<CompletionResponse> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`timeout after ${timeoutMs}ms`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      provider.complete(request, controller.signal),
      timeoutPromise,
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export interface MatrixOptions {
  readonly provider: Provider;
  readonly models: readonly ModelInfo[];
  readonly cases: readonly AdversarialCase[];
  readonly concurrency: number;
  readonly timeoutMs: number;
  readonly maxTokens?: number;
  readonly temperature?: number;
  readonly systemPrompt?: string;
  /** Prompt representation: framed (default), raw packet-only or core reference + packet. */
  readonly promptMode?: "framed" | "raw" | "core";
  /** Language reference text prepended to the packet in core prompt mode. */
  readonly coreReference?: string;
  /** Repetitions per (model, case); default 1. */
  readonly runsPerCase?: number;
}

interface MatrixTask {
  readonly model: ModelInfo;
  readonly item: AdversarialCase;
  readonly runIndex: number;
}

export async function runMatrix(options: MatrixOptions): Promise<RunResult[]> {
  if (!Number.isInteger(options.timeoutMs) || options.timeoutMs < 1) {
    throw new Error("timeoutMs must be a positive integer");
  }
  const runsPerCase = options.runsPerCase ?? 1;
  if (!Number.isInteger(runsPerCase) || runsPerCase < 1) {
    throw new Error("runsPerCase must be a positive integer");
  }
  const maxTokens = options.maxTokens ?? 400;
  const temperature = options.temperature ?? 0;
  const explicitSystemPrompt = options.systemPrompt;
  const promptMode = options.promptMode ?? "framed";
  if (promptMode !== "framed" && promptMode !== "raw" && promptMode !== "core") {
    throw new Error('promptMode must be "framed", "raw" or "core"');
  }
  if (promptMode === "core" && options.coreReference === undefined) {
    throw new Error('promptMode "core" requires coreReference');
  }

  const tasks: MatrixTask[] = [];
  for (const model of options.models) {
    for (const item of options.cases) {
      for (let runIndex = 1; runIndex <= runsPerCase; runIndex += 1) {
        tasks.push({ model, item, runIndex });
      }
    }
  }

  return runWithConcurrency(
    tasks,
    options.concurrency,
    async (task: MatrixTask): Promise<RunResult> => {
      const prompt =
        promptMode === "raw"
          ? buildRawPrompt(task.item)
          : promptMode === "core"
            ? buildCorePrompt(task.item, options.coreReference ?? "")
            : buildPrompt(task.item);
      const systemPrompt =
        explicitSystemPrompt ??
        (promptMode === "raw" || promptMode === "core"
          ? ""
          : systemPromptForCase(task.item));
      const request: CompletionRequest = {
        model: task.model.id,
        case: task.item,
        systemPrompt,
        prompt,
        maxTokens,
        temperature,
      };
      const startedAt = Date.now();
      let response: CompletionResponse | null = null;
      let error: string | null = null;
      let errorKind: ErrorKind | null = null;
      let attempts = 0;
      try {
        response = await completeWithTimeout(
          options.provider,
          request,
          options.timeoutMs,
        );
        attempts = typeof response.attempts === "number" ? response.attempts : 1;
        error = response.error;
        errorKind = response.errorKind ?? null;
        if (error !== null && errorKind === null) {
          errorKind = inferErrorKind(error, response.status);
        }
        if (error === null) {
          if (response.status !== null && response.status !== 200) {
            error = `HTTP ${response.status}`;
            errorKind = inferErrorKind(error, response.status);
          } else if (
            typeof response.text !== "string" ||
            response.text.trim().length === 0
          ) {
            error = "chat completion response has no message content";
            errorKind = "empty_response";
          }
        }
      } catch (caught) {
        error = errorMessage(caught);
        errorKind = /^timeout after /.test(error) ? "timeout" : "provider_error";
      }
      const latencyMs = Math.max(0, Date.now() - startedAt);
      return {
        model: task.model.id,
        caseId: task.item.id,
        category: task.item.category,
        expected: task.item.expected,
        runIndex: task.runIndex,
        responseText: response?.text ?? null,
        usage: response?.usage ?? null,
        latencyMs,
        status: response?.status ?? null,
        finishReason: response?.finishReason ?? null,
        error,
        errorKind,
        attempts,
      };
    },
  );
}
