// Resilience tests: retries/backoff, rate-limit header waits, free-model
// pacing, unsupported classification, error-only audit exclusion and no_data.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  OPENROUTER_BASE_URL,
  RequestPacer,
  createLiveProvider,
  mergeRetryDelays,
  parseRetryBodyDelay,
  parseRetryHeaderDelay,
  runMatrix,
  type Provider,
} from "../src/runner.ts";
import { auditResults } from "../src/auditor.ts";
import { generateCases } from "../src/generator.ts";
import { buildBenchSummary, renderMarkdown, type BenchReport } from "../src/report.ts";
import type {
  AdversarialCase,
  CompletionRequest,
  CompletionResponse,
  ModelInfo,
  RunResult,
} from "../src/types.ts";

function byId(cases: readonly AdversarialCase[], id: string): AdversarialCase {
  const found = cases.find((item) => item.id === id);
  assert.ok(found, `missing case ${id}`);
  return found;
}

function makeRequest(model: string): CompletionRequest {
  const item = generateCases()[0]!;
  return {
    model,
    case: item,
    systemPrompt: "system",
    prompt: "prompt",
    maxTokens: 32,
    temperature: 0,
  };
}

function okBody(content = "wave ok"): string {
  return JSON.stringify({
    choices: [{ message: { content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
  });
}

function okResponse(content = "wave ok"): Response {
  return new Response(okBody(content), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function urlOf(input: RequestInfo | URL): string {
  return typeof input === "string"
    ? input
    : input instanceof URL
      ? input.toString()
      : input.url;
}

function typedFetch(
  handler: (
    url: string,
    init: RequestInit | undefined,
  ) => Promise<Response> | Response,
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) =>
    await handler(urlOf(input), init)) as typeof fetch;
}

function requestModel(init: RequestInit | undefined): string {
  const body = typeof init?.body === "string" ? init.body : "{}";
  const parsed = JSON.parse(body) as { model?: string };
  return parsed.model ?? "";
}

test("resilience: 429 retries with exponential backoff then succeeds", async () => {
  let calls = 0;
  const sleeps: number[] = [];
  const fetchImpl = typedFetch(() => {
    calls += 1;
    if (calls === 1) {
      return new Response("rate limited", { status: 429 });
    }
    if (calls === 2) {
      throw new Error("network down");
    }
    return okResponse();
  });
  const provider = createLiveProvider({
    apiKey: "offline-key",
    fetchImpl,
    maxAttempts: 5,
    retryBaseDelayMs: 100,
    retryMaxDelayMs: 60_000,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    now: () => 0,
  });
  const response = await provider.complete(makeRequest("open/model"));
  assert.equal(response.status, 200);
  assert.equal(response.text, "wave ok");
  assert.equal(response.error, null);
  assert.equal(response.errorKind, null);
  assert.equal(response.attempts, 3);
  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [100, 200]);
});

test("resilience: 5xx exhaustion preserves final error and attempt count", async () => {
  let calls = 0;
  const sleeps: number[] = [];
  const fetchImpl = typedFetch(() => {
    calls += 1;
    return new Response("bad gateway", { status: 502 });
  });
  const provider = createLiveProvider({
    apiKey: "offline-key",
    fetchImpl,
    maxAttempts: 3,
    retryBaseDelayMs: 50,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    now: () => 0,
  });
  const response = await provider.complete(makeRequest("open/model"));
  assert.equal(calls, 3);
  assert.equal(response.attempts, 3);
  assert.equal(response.status, 502);
  assert.equal(response.errorKind, "server_error");
  assert.ok(response.error?.includes("HTTP 502"));
  assert.deepEqual(sleeps, [50, 100]);
});

test("resilience: X-RateLimit-Reset is honored with injected clock", async () => {
  let nowMs = 1_700_000_000_000;
  let calls = 0;
  const sleeps: number[] = [];
  const fetchImpl = typedFetch(() => {
    calls += 1;
    if (calls === 1) {
      return new Response("slow down", {
        status: 429,
        headers: { "X-RateLimit-Reset": String(nowMs + 15_000) },
      });
    }
    return okResponse();
  });
  const provider = createLiveProvider({
    apiKey: "offline-key",
    fetchImpl,
    maxAttempts: 3,
    sleep: async (ms) => {
      sleeps.push(ms);
      nowMs += ms;
    },
    now: () => nowMs,
    retryBaseDelayMs: 100,
    retryMaxDelayMs: 60_000,
  });
  const response = await provider.complete(makeRequest("open/model"));
  assert.equal(response.error, null);
  assert.equal(response.attempts, 2);
  assert.deepEqual(sleeps, [15_000]);
});

test("resilience: 429 body metadata X-RateLimit-Reset is honored when HTTP headers lack it", async () => {
  let nowMs = 1_700_000_000_000;
  let calls = 0;
  const sleeps: number[] = [];
  const fetchImpl = typedFetch(() => {
    calls += 1;
    if (calls === 1) {
      return new Response(
        JSON.stringify({
          error: {
            message: "Rate limit exceeded: free-models-per-min",
            code: 429,
            metadata: {
              headers: {
                "X-RateLimit-Limit": "20",
                "X-RateLimit-Remaining": "0",
                "X-RateLimit-Reset": String(nowMs + 12_000),
              },
            },
          },
        }),
        { status: 429, headers: { "content-type": "application/json" } },
      );
    }
    return okResponse();
  });
  const provider = createLiveProvider({
    apiKey: "offline-key",
    fetchImpl,
    maxAttempts: 3,
    retryBaseDelayMs: 100,
    retryMaxDelayMs: 60_000,
    sleep: async (ms) => {
      sleeps.push(ms);
      nowMs += ms;
    },
    now: () => nowMs,
  });
  const response = await provider.complete(makeRequest("open/model"));
  assert.equal(calls, 2);
  assert.equal(response.attempts, 2);
  assert.equal(response.error, null);
  assert.equal(response.text, "wave ok");
  assert.deepEqual(sleeps, [12_000]);
});

test("resilience: body metadata hints are case-insensitive and merge longest with HTTP headers", async () => {
  const baseNow = 1_700_000_000_000;
  const body = JSON.stringify({
    error: {
      message: "rate limited",
      code: 429,
      metadata: {
        headers: {
          "x-ratelimit-reset": String(baseNow + 4_000),
          "Retry-After": "9",
        },
      },
    },
  });
  // Longest hint inside the body wins (Retry-After 9s over reset 4s).
  assert.equal(parseRetryBodyDelay(body, baseNow, 60_000), 9_000);
  // Capped at retryMaxDelayMs.
  assert.equal(parseRetryBodyDelay(body, baseNow, 5_000), 5_000);
  // Non-JSON bodies and payloads without metadata.headers yield null.
  assert.equal(parseRetryBodyDelay("rate limited", baseNow, 60_000), null);
  assert.equal(
    parseRetryBodyDelay(
      JSON.stringify({ error: { message: "no metadata" } }),
      baseNow,
      60_000,
    ),
    null,
  );
  // Merge picks the longest valid hint across HTTP headers and body.
  assert.equal(mergeRetryDelays(2_000, 9_000), 9_000);
  assert.equal(mergeRetryDelays(11_000, 9_000), 11_000);
  assert.equal(mergeRetryDelays(null, 9_000), 9_000);
  assert.equal(mergeRetryDelays(2_000, null), 2_000);
  assert.equal(mergeRetryDelays(null, null), null);

  // Retry path: HTTP reset (2s) + body Retry-After (9s) => waits 9s then succeeds.
  let nowMs = 1_700_000_000_000;
  let calls = 0;
  const sleeps: number[] = [];
  const provider = createLiveProvider({
    apiKey: "offline-key",
    maxAttempts: 2,
    retryBaseDelayMs: 100,
    retryMaxDelayMs: 60_000,
    now: () => nowMs,
    sleep: async (ms) => {
      sleeps.push(ms);
      nowMs += ms;
    },
    fetchImpl: typedFetch(() => {
      calls += 1;
      if (calls === 1) {
        return new Response(
          JSON.stringify({
            error: {
              message: "rate limited",
              code: 429,
              metadata: { headers: { "retry-after": "9" } },
            },
          }),
          {
            status: 429,
            headers: { "X-RateLimit-Reset": String(nowMs + 2_000) },
          },
        );
      }
      return okResponse();
    }),
  });
  const response = await provider.complete(makeRequest("open/model"));
  assert.equal(calls, 2);
  assert.equal(response.attempts, 2);
  assert.equal(response.error, null);
  assert.deepEqual(sleeps, [9_000]);
});

test("resilience: retry waits are capped and Retry-After is parsed", async () => {
  let nowMs = 1_700_000_000_000;
  const sleeps: number[] = [];
  let calls = 0;
  const fetchImpl = typedFetch(() => {
    calls += 1;
    if (calls === 1) {
      return new Response("much later", {
        status: 429,
        headers: { "X-RateLimit-Reset": String(nowMs + 120_000) },
      });
    }
    if (calls === 2) {
      return new Response("seconds", {
        status: 429,
        headers: { "Retry-After": "7" },
      });
    }
    if (calls === 3) {
      return new Response("date", {
        status: 429,
        headers: { "Retry-After": new Date(nowMs + 2_000).toUTCString() },
      });
    }
    return okResponse();
  });
  const provider = createLiveProvider({
    apiKey: "offline-key",
    fetchImpl,
    maxAttempts: 5,
    sleep: async (ms) => {
      sleeps.push(ms);
      nowMs += ms;
    },
    now: () => nowMs,
    retryBaseDelayMs: 100,
    retryMaxDelayMs: 60_000,
  });
  const response = await provider.complete(makeRequest("open/model"));
  assert.equal(response.error, null);
  assert.equal(response.attempts, 4);
  assert.deepEqual(sleeps, [60_000, 7_000, 2_000]);

  const headers = new Headers({ "Retry-After": "0" });
  assert.equal(parseRetryHeaderDelay(headers, 0, 60_000), 0);
  assert.equal(parseRetryHeaderDelay(new Headers(), 0, 60_000), null);
});

test("resilience: 400 tools error is not retried and classified unsupported", async () => {
  let calls = 0;
  const sleeps: number[] = [];
  const fetchImpl = typedFetch(() => {
    calls += 1;
    return new Response(
      JSON.stringify({
        error: {
          message: "The toolcall model requires a non-empty 'tools' array",
        },
      }),
      { status: 400 },
    );
  });
  const provider = createLiveProvider({
    apiKey: "offline-key",
    fetchImpl,
    maxAttempts: 5,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    now: () => 0,
  });
  const response = await provider.complete(makeRequest("scaledown/toolcall:free"));
  assert.equal(calls, 1);
  assert.equal(response.attempts, 1);
  assert.equal(response.status, 400);
  assert.equal(response.errorKind, "unsupported");
  assert.ok(response.error?.includes("HTTP 400"));
  assert.deepEqual(sleeps, []);

  // A generic 400 is not retried either, but is not classified unsupported.
  let genericCalls = 0;
  const generic = createLiveProvider({
    apiKey: "offline-key",
    fetchImpl: typedFetch(() => {
      genericCalls += 1;
      return new Response("bad request", { status: 400 });
    }),
    maxAttempts: 5,
    sleep: async () => {},
    now: () => 0,
  });
  const genericResponse = await generic.complete(makeRequest("open/model"));
  assert.equal(genericCalls, 1);
  assert.equal(genericResponse.errorKind, "http_error");
  assert.equal(genericResponse.attempts, 1);
});

test("resilience: empty 200 content is empty_response and not retried", async () => {
  let calls = 0;
  const provider = createLiveProvider({
    apiKey: "offline-key",
    fetchImpl: typedFetch(() => {
      calls += 1;
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "" }, finish_reason: "stop" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }),
    maxAttempts: 5,
    sleep: async () => {},
    now: () => 0,
  });
  const response = await provider.complete(makeRequest("open/model"));
  assert.equal(calls, 1);
  assert.equal(response.attempts, 1);
  assert.equal(response.errorKind, "empty_response");
  assert.ok(response.error?.includes("no message content"));
});

test("resilience: free-model pacing enforces 20 requests per minute", async () => {
  let nowMs = 0;
  const sleeps: number[] = [];
  const calls: string[] = [];
  const fetchImpl = typedFetch((_url, init) => {
    calls.push(requestModel(init));
    return okResponse();
  });
  const provider = createLiveProvider({
    apiKey: "offline-key",
    fetchImpl,
    freeRpm: 20,
    maxAttempts: 1,
    now: () => nowMs,
    sleep: async (ms) => {
      sleeps.push(ms);
      nowMs += ms;
    },
  });

  for (let i = 0; i < 3; i += 1) {
    const response = await provider.complete(makeRequest("vendor/model:free"));
    assert.equal(response.error, null);
  }
  // 20 rpm => 3000 ms between request starts.
  assert.deepEqual(sleeps, [3_000, 3_000]);

  // Non-free models are not paced.
  for (let i = 0; i < 3; i += 1) {
    const response = await provider.complete(makeRequest("vendor/paid"));
    assert.equal(response.error, null);
  }
  assert.deepEqual(sleeps, [3_000, 3_000]);
  assert.equal(calls.length, 6);
});

test("resilience: pacer spaces concurrent slots by interval", async () => {
  const nowMs = 0;
  const waits: number[] = [];
  const pacer = new RequestPacer({
    intervalMs: 3_000,
    now: () => nowMs,
    sleep: async (ms) => {
      waits.push(ms);
    },
  });
  await Promise.all([pacer.acquire(), pacer.acquire(), pacer.acquire()]);
  assert.deepEqual(waits, [3_000, 6_000]);
});

function resultFixture(overrides: Partial<RunResult>): RunResult {
  const cases = generateCases();
  const item = byId(cases, "tbl_row_col_mismatch");
  return {
    model: "m",
    caseId: item.id,
    category: item.category,
    expected: item.expected,
    responseText: null,
    usage: null,
    latencyMs: 1,
    status: 200,
    finishReason: "stop",
    error: null,
    errorKind: null,
    attempts: 1,
    ...overrides,
  };
}

test("resilience: audit ignores error and empty results and reports no_data", () => {
  const cases = generateCases();
  const errorCase = byId(cases, "tbl_row_col_mismatch");
  const validCase = byId(cases, "escaped_quotes_backslash");
  const conformant =
    '@H=1|f=coder|t=arch|id=tbl_row_col_mismatch|op=ERR|p=2|m=min|d=m>m|err=E_SCHEMA|msg="E_SCHEMA"';
  const results: RunResult[] = [
    resultFixture({
      model: "m-mixed",
      caseId: errorCase.id,
      category: errorCase.category,
      expected: errorCase.expected,
      responseText: conformant,
    }),
    resultFixture({
      model: "m-mixed",
      caseId: validCase.id,
      category: validCase.category,
      expected: validCase.expected,
      responseText: "HTTP 429: rate limited",
      status: 429,
      error: "HTTP 429: rate limited",
      errorKind: "rate_limit",
      attempts: 5,
    }),
    resultFixture({
      model: "m-mixed",
      caseId: validCase.id,
      category: validCase.category,
      expected: validCase.expected,
      responseText: null,
      status: 200,
      error: "chat completion response has no message content",
      errorKind: "empty_response",
    }),
    resultFixture({
      model: "m-errors",
      caseId: validCase.id,
      category: validCase.category,
      expected: validCase.expected,
      responseText: "boom",
      status: 500,
      error: "HTTP 500: boom",
      errorKind: "server_error",
      attempts: 5,
    }),
    resultFixture({
      model: "m-blank",
      caseId: validCase.id,
      category: validCase.category,
      expected: validCase.expected,
      responseText: "   ",
      status: 200,
      error: null,
      errorKind: null,
    }),
  ];

  const report = auditResults(results, cases);
  assert.equal(report.perCase.length, 1);
  assert.equal(report.perCase[0]?.model, "m-mixed");
  assert.equal(report.perCase[0]?.caseId, errorCase.id);
  assert.equal(report.perCase[0]?.verdict, "conformant");

  const mixed = report.summary.find((row) => row.model === "m-mixed");
  const errorsOnly = report.summary.find((row) => row.model === "m-errors");
  const blankOnly = report.summary.find((row) => row.model === "m-blank");
  assert.ok(mixed && errorsOnly && blankOnly);
  assert.equal(mixed.verdict, "conformant");
  assert.equal(mixed.cases, 1);
  assert.equal(mixed.totalFindings, 0);
  assert.equal(errorsOnly.verdict, "no_data");
  assert.equal(errorsOnly.cases, 0);
  assert.equal(errorsOnly.totalFindings, 0);
  assert.equal(blankOnly.verdict, "no_data");
  assert.equal(blankOnly.cases, 0);
  for (const count of Object.values(report.ruleTotals)) {
    assert.equal(count, 0);
  }
});

test("resilience: report summary counts errors by type and audits ok only", async () => {
  const cases = generateCases();
  const caseItem = byId(cases, "unclosed_quote");
  const provider: Provider = {
    kind: "mock",
    listModels: async () => [],
    complete: async (request: CompletionRequest): Promise<CompletionResponse> => {
      if (request.model === "m-ok") {
        return {
          text: '@H=1|f=coder|t=arch|id=unclosed_quote|op=ERR|p=2|m=min|d=m>m|err=E_PARSE|msg="E_PARSE"',
          usage: null,
          status: 200,
          finishReason: "stop",
          error: null,
          errorKind: null,
          attempts: 1,
        };
      }
      if (request.model === "m-unsupported") {
        return {
          text: "requires tools",
          usage: null,
          status: 400,
          finishReason: null,
          error: "HTTP 400: requires a non-empty 'tools' array",
          errorKind: "unsupported",
          attempts: 1,
        };
      }
      return {
        text: null,
        usage: null,
        status: 429,
        finishReason: null,
        error: "HTTP 429: rate limited",
        errorKind: "rate_limit",
        attempts: 5,
      };
    },
  };
  const models: ModelInfo[] = [
    { id: "m-ok", name: "ok" },
    { id: "m-unsupported", name: "unsupported" },
    { id: "m-ratelimited", name: "ratelimited" },
  ];
  const results = await runMatrix({
    provider,
    models,
    cases: [caseItem],
    concurrency: 3,
    timeoutMs: 1000,
  });
  assert.equal(results.find((r) => r.model === "m-ok")?.errorKind, null);
  assert.equal(
    results.find((r) => r.model === "m-unsupported")?.errorKind,
    "unsupported",
  );
  assert.equal(
    results.find((r) => r.model === "m-ratelimited")?.errorKind,
    "rate_limit",
  );
  assert.equal(results.find((r) => r.model === "m-ratelimited")?.attempts, 5);

  const audit = auditResults(results, [caseItem]);
  const summary = buildBenchSummary(results, audit);
  assert.equal(summary.requests_total, 3);
  assert.equal(summary.ok, 1);
  assert.equal(summary.errors_total, 2);
  assert.equal(summary.errors_by_type["unsupported"], 1);
  assert.equal(summary.errors_by_type["rate_limit"], 1);
  assert.equal(summary.errors_by_type["server_error"], 0);
  assert.deepEqual(summary.unsupported_models, ["m-unsupported"]);
  assert.equal(summary.audit.cases, 1);
  assert.equal(summary.audit.models, 3);

  const auditSummary = audit.summary;
  assert.equal(auditSummary.find((row) => row.model === "m-ok")?.verdict, "conformant");
  assert.equal(
    auditSummary.find((row) => row.model === "m-unsupported")?.verdict,
    "no_data",
  );
  assert.equal(
    auditSummary.find((row) => row.model === "m-ratelimited")?.verdict,
    "no_data",
  );

  const report: BenchReport = {
    schemaVersion: 1,
    generatedAt: "2026-12-18T00:00:00.000Z",
    mode: "run",
    provider: "mock",
    config: {
      baseUrl: OPENROUTER_BASE_URL,
      concurrency: 3,
      timeoutMs: 1000,
      maxTokens: 400,
      temperature: 0,
      modelFilter: null,
      limit: null,
      requestedModels: [],
      requestedCases: [],
      freeRpm: 20,
      maxRetries: 5,
      exclude: [],
    },
    cases: [caseItem],
    plan: {
      models: ["m-ok", "m-unsupported", "m-ratelimited"],
      plannedRequests: 3,
      modelListSource: "explicit_models",
      note: null,
      skipped: [],
    },
    results,
    summary,
    audit,
  };
  const markdown = renderMarkdown(report);
  assert.ok(markdown.includes("- requests_total: 3"));
  assert.ok(markdown.includes("- ok: 1"));
  assert.ok(markdown.includes("errors_by_type:"));
  assert.ok(markdown.includes("unsupported=1"));
  assert.ok(markdown.includes("no_data"));
});
