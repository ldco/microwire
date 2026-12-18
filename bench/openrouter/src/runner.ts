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
  ModelInfo,
  RunResult,
  TokenUsage,
} from "./types.ts";
import { BENCH_SYSTEM_PROMPT, buildPrompt } from "./generator.ts";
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

type MockProfile = "strict" | "heroic" | "leaky" | "soft";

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

/** Deterministic offline provider. No timers, no randomness, no network. */
export function createMockProvider(): Provider {
  return {
    kind: "mock",
    listModels: async () => [...MOCK_MODELS],
    complete: async (request: CompletionRequest) => {
      const profile = mockProfile(request.model);
      const text =
        request.case.expected === "valid"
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
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Model selection
// ---------------------------------------------------------------------------

export interface ModelSelectionOptions {
  readonly requestedModels?: readonly string[];
  readonly filter?: string;
  readonly limit?: number;
}

export function selectModels(
  catalog: readonly ModelInfo[],
  options: ModelSelectionOptions,
): ModelInfo[] {
  const requested: string[] = [];
  for (const id of options.requestedModels ?? []) {
    if (id.length > 0 && !requested.includes(id)) {
      requested.push(id);
    }
  }

  let selected: ModelInfo[];
  if (requested.length > 0) {
    const byId = new Map(catalog.map((model) => [model.id, model]));
    selected = requested.map(
      (id) => byId.get(id) ?? { id, name: id },
    );
  } else {
    selected = [...catalog].sort((a, b) => a.id.localeCompare(b.id));
  }

  const filter = options.filter;
  if (filter !== undefined && filter.length > 0) {
    const needle = filter.toLowerCase();
    selected = selected.filter((model) =>
      model.id.toLowerCase().includes(needle),
    );
  }

  if (options.limit !== undefined) {
    if (!Number.isInteger(options.limit) || options.limit < 1) {
      throw new Error("limit must be a positive integer");
    }
    selected = selected.slice(0, options.limit);
  }

  return selected;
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

export interface LiveProviderOptions {
  readonly apiKey: string;
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

/** Live OpenRouter provider. Only constructed when --live is explicit. */
export function createLiveProvider(options: LiveProviderOptions): Provider {
  const baseUrl = options.baseUrl ?? OPENROUTER_BASE_URL;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const fetchImpl: typeof fetch =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const apiKey = options.apiKey;

  const listModels = async (): Promise<ModelInfo[]> => {
    const response = await fetchWithTimeout(
      fetchImpl,
      `${baseUrl}/models`,
      {
        method: "GET",
        headers: { Accept: "application/json" },
      },
      timeoutMs,
    );
    const rawText = await response.text();
    if (!response.ok) {
      throw new Error(`model list failed: HTTP ${response.status}`);
    }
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
  };

  const complete = async (
    request: CompletionRequest,
    signal?: AbortSignal,
  ): Promise<CompletionResponse> => {
    const body = {
      model: request.model,
      messages: [
        { role: "system", content: request.systemPrompt },
        { role: "user", content: request.prompt },
      ],
      temperature: request.temperature,
      max_tokens: request.maxTokens,
      usage: { include: true },
    };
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
      return {
        text: null,
        usage: null,
        status: null,
        finishReason: null,
        error: errorMessage(error),
      };
    }

    const status = response.status;
    let rawText: string;
    try {
      rawText = await response.text();
    } catch (error) {
      return {
        text: null,
        usage: null,
        status,
        finishReason: null,
        error: `response body failed: ${errorMessage(error)}`,
      };
    }

    if (!response.ok) {
      const detail = bounded(rawText.trim(), 500);
      return {
        text: rawText.length > 0 ? bounded(rawText, 4000) : null,
        usage: null,
        status,
        finishReason: null,
        error:
          detail.length > 0
            ? `HTTP ${status}: ${detail}`
            : `HTTP ${status}`,
      };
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
      };
    }

    const content = extractContent(payload);
    const usage = parseUsage(payload);
    const finishReason = extractFinishReason(payload);
    const payloadError = extractPayloadError(payload);

    if (content === null) {
      return {
        text: null,
        usage,
        status,
        finishReason,
        error: payloadError ?? "chat completion response has no message content",
      };
    }
    return {
      text: content,
      usage,
      status,
      finishReason,
      error: payloadError,
    };
  };

  return { kind: "live", listModels, complete };
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message.length > 0 ? error.message : error.name;
  }
  return String(error);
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
}

interface MatrixTask {
  readonly model: ModelInfo;
  readonly item: AdversarialCase;
}

export async function runMatrix(options: MatrixOptions): Promise<RunResult[]> {
  if (!Number.isInteger(options.timeoutMs) || options.timeoutMs < 1) {
    throw new Error("timeoutMs must be a positive integer");
  }
  const maxTokens = options.maxTokens ?? 400;
  const temperature = options.temperature ?? 0;
  const systemPrompt = options.systemPrompt ?? BENCH_SYSTEM_PROMPT;

  const tasks: MatrixTask[] = [];
  for (const model of options.models) {
    for (const item of options.cases) {
      tasks.push({ model, item });
    }
  }

  return runWithConcurrency(
    tasks,
    options.concurrency,
    async (task: MatrixTask): Promise<RunResult> => {
      const prompt = buildPrompt(task.item);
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
      try {
        response = await completeWithTimeout(
          options.provider,
          request,
          options.timeoutMs,
        );
        if (response.error !== null) {
          error = response.error;
        }
      } catch (caught) {
        error = errorMessage(caught);
      }
      const latencyMs = Math.max(0, Date.now() - startedAt);
      return {
        model: task.model.id,
        caseId: task.item.id,
        category: task.item.category,
        expected: task.item.expected,
        responseText: response?.text ?? null,
        usage: response?.usage ?? null,
        latencyMs,
        status: response?.status ?? null,
        finishReason: response?.finishReason ?? null,
        error,
      };
    },
  );
}
