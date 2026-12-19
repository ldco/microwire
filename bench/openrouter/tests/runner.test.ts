// Runner tests: offline mock determinism, model selection, bounded
// concurrency, timeout/error recording, injected live fetch parsing.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MOCK_MODELS,
  OPENROUTER_BASE_URL,
  createLiveProvider,
  createMockProvider,
  runMatrix,
  runWithConcurrency,
  selectModels,
  type Provider,
} from "../src/runner.ts";
import {
  buildCorePrompt,
  buildPrompt,
  buildRawPrompt,
  generateCases,
  systemPromptForCase,
} from "../src/generator.ts";
import { auditResults } from "../src/auditor.ts";
import type {
  AdversarialCase,
  CompletionRequest,
  CompletionResponse,
  ModelInfo,
} from "../src/types.ts";

function byId(cases: readonly AdversarialCase[], id: string): AdversarialCase {
  const found = cases.find((item) => item.id === id);
  assert.ok(found, `missing case ${id}`);
  return found;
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

test("runner: selectModels supports filter, limit and explicit lists", () => {
  const sorted = selectModels(MOCK_MODELS, {});
  assert.deepEqual(
    sorted.map((model) => model.id),
    ["mock:heroic", "mock:leaky", "mock:soft", "mock:strict"],
  );

  const filtered = selectModels(MOCK_MODELS, { filter: "MOCK:S" });
  assert.deepEqual(
    filtered.map((model) => model.id),
    ["mock:soft", "mock:strict"],
  );

  const limited = selectModels(MOCK_MODELS, { filter: "mock:", limit: 2 });
  assert.equal(limited.length, 2);

  const explicit = selectModels(MOCK_MODELS, {
    requestedModels: ["mock:strict", "custom:model", "mock:strict"],
  });
  assert.deepEqual(
    explicit.map((model) => model.id),
    ["mock:strict", "custom:model"],
  );
});

test("runner: mock provider is deterministic, offline and records records", async () => {
  const cases = generateCases();
  const subset = [
    byId(cases, "tbl_row_col_mismatch"),
    byId(cases, "escaped_quotes_backslash"),
    byId(cases, "only_input_data_with_in_valid"),
  ];
  const models: ModelInfo[] = selectModels(MOCK_MODELS, {
    requestedModels: ["mock:strict", "mock:heroic"],
  });

  const first = await withPoisonedFetch(() =>
    runMatrix({
      provider: createMockProvider(),
      models,
      cases: subset,
      concurrency: 3,
      timeoutMs: 1000,
    }),
  );
  const second = await runMatrix({
    provider: createMockProvider(),
    models,
    cases: subset,
    concurrency: 2,
    timeoutMs: 1000,
  });

  assert.equal(first.length, 6);
  assert.deepEqual(
    first.map((result) => `${result.model}/${result.caseId}`),
    [
      "mock:strict/tbl_row_col_mismatch",
      "mock:strict/escaped_quotes_backslash",
      "mock:strict/only_input_data_with_in_valid",
      "mock:heroic/tbl_row_col_mismatch",
      "mock:heroic/escaped_quotes_backslash",
      "mock:heroic/only_input_data_with_in_valid",
    ],
  );
  for (const result of first) {
    assert.ok(typeof result.responseText === "string" && result.responseText.length > 0);
    assert.ok(result.usage !== null);
    assert.ok(typeof result.usage?.totalTokens === "number");
    assert.ok(typeof result.latencyMs === "number" && result.latencyMs >= 0);
    assert.equal(result.error, null);
    assert.equal(result.status, 200);
  }
  assert.deepEqual(
    first.map((result) => ({
      model: result.model,
      caseId: result.caseId,
      responseText: result.responseText,
      usage: result.usage,
      status: result.status,
      finishReason: result.finishReason,
      error: result.error,
    })),
    second.map((result) => ({
      model: result.model,
      caseId: result.caseId,
      responseText: result.responseText,
      usage: result.usage,
      status: result.status,
      finishReason: result.finishReason,
      error: result.error,
    })),
  );
});

test("runner: promptMode raw sends packet only without system; framed keeps defaults", async () => {
  const item = byId(generateCases(), "tbl_row_col_mismatch");
  const captured: CompletionRequest[] = [];
  const provider: Provider = {
    kind: "mock",
    listModels: async () => [],
    complete: async (request): Promise<CompletionResponse> => {
      captured.push(request);
      return {
        text: "x",
        usage: null,
        status: 200,
        finishReason: "stop",
        error: null,
        errorKind: null,
        attempts: 1,
      };
    },
  };
  const models: ModelInfo[] = [{ id: "m:x", name: "m:x" }];
  const cases = [item];
  await runMatrix({
    provider,
    models,
    cases,
    concurrency: 1,
    timeoutMs: 1000,
    promptMode: "raw",
  });
  await runMatrix({ provider, models, cases, concurrency: 1, timeoutMs: 1000 });
  await runMatrix({
    provider,
    models,
    cases,
    concurrency: 1,
    timeoutMs: 1000,
    promptMode: "raw",
    systemPrompt: "CUSTOM SYSTEM",
  });
  assert.equal(captured.length, 3);
  assert.equal(captured[0]?.prompt, buildRawPrompt(item));
  assert.equal(captured[0]?.prompt, item.packet);
  assert.equal(captured[0]?.systemPrompt, "");
  assert.equal(captured[1]?.prompt, buildPrompt(item));
  assert.equal(captured[1]?.systemPrompt, systemPromptForCase(item));
  assert.equal(captured[2]?.prompt, item.packet);
  assert.equal(captured[2]?.systemPrompt, "CUSTOM SYSTEM");

  await runMatrix({
    provider,
    models,
    cases,
    concurrency: 1,
    timeoutMs: 1000,
    promptMode: "core",
    coreReference: "CORE REFERENCE",
  });
  await runMatrix({
    provider,
    models,
    cases,
    concurrency: 1,
    timeoutMs: 1000,
    promptMode: "core",
    coreReference: "CORE REFERENCE",
    systemPrompt: "CUSTOM SYSTEM",
  });
  assert.equal(captured.length, 5);
  assert.equal(captured[3]?.prompt, buildCorePrompt(item, "CORE REFERENCE"));
  assert.equal(captured[3]?.prompt, `CORE REFERENCE\n\n${item.packet}`);
  assert.equal(captured[3]?.systemPrompt, "");
  assert.equal(captured[4]?.prompt, buildCorePrompt(item, "CORE REFERENCE"));
  assert.equal(captured[4]?.systemPrompt, "CUSTOM SYSTEM");
});

test("runner: live provider omits system message when systemPrompt is empty", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const fakeFetch = (async (
    _input: string | URL | Request,
    init?: RequestInit,
  ) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
  const item = byId(generateCases(), "unclosed_quote");
  const provider = createLiveProvider({
    apiKey: "k",
    fetchImpl: fakeFetch,
    timeoutMs: 500,
    maxAttempts: 1,
  });
  const base = {
    model: "live/model",
    case: item,
    maxTokens: 400,
    temperature: 0,
  };
  await provider.complete({ ...base, systemPrompt: "", prompt: item.packet });
  await provider.complete({ ...base, systemPrompt: "SYS", prompt: "P" });
  assert.deepEqual(bodies[0]?.["messages"], [
    { role: "user", content: item.packet },
  ]);
  assert.deepEqual(bodies[1]?.["messages"], [
    { role: "system", content: "SYS" },
    { role: "user", content: "P" },
  ]);
});

test("runner: mock profiles produce the expected deterministic findings", async () => {
  const cases = generateCases();
  const subset = [
    byId(cases, "tbl_row_col_mismatch"),
    byId(cases, "escaped_quotes_backslash"),
    byId(cases, "only_input_data_with_in_valid"),
  ];
  const models = selectModels(MOCK_MODELS, {});
  const results = await runMatrix({
    provider: createMockProvider(),
    models,
    cases: subset,
    concurrency: 4,
    timeoutMs: 1000,
  });
  const report = auditResults(results, subset);
  const counts = new Map(
    report.summary.map((row) => [row.model, row.totalFindings]),
  );
  assert.equal(counts.get("mock:strict"), 0);
  assert.equal(counts.get("mock:heroic"), 2);
  assert.equal(counts.get("mock:leaky"), 3);
  assert.equal(counts.get("mock:soft"), 2);

  const strict = report.summary.find((row) => row.model === "mock:strict");
  assert.ok(strict);
  assert.equal(strict.verdict, "conformant");
  assert.ok(strict.findingsByRule["R01_MISSING_EXPECTED_ERR"] === 0);
});

test("runner: bounded concurrency is respected deterministically", async () => {
  let active = 0;
  let maxActive = 0;
  const provider: Provider = {
    kind: "mock",
    listModels: async () => [],
    complete: async (): Promise<CompletionResponse> => {
      active += 1;
      if (active > maxActive) {
        maxActive = active;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 15));
      active -= 1;
      return {
        text: '@H=1|f=coder|t=arch|id=x|op=OK|p=2|m=min|d=m>m|sum="ok"',
        usage: null,
        status: 200,
        finishReason: "stop",
        error: null,
        errorKind: null,
        attempts: 1,
      };
    },
  };
  const models: ModelInfo[] = [
    { id: "m:one", name: "m:one" },
    { id: "m:two", name: "m:two" },
  ];
  const cases = generateCases().slice(0, 4);
  const results = await runMatrix({
    provider,
    models,
    cases,
    concurrency: 3,
    timeoutMs: 1000,
  });
  assert.equal(results.length, 8);
  assert.equal(maxActive, 3);

  await assert.rejects(
    () => runWithConcurrency([1, 2], 0, async (item) => item),
    /positive integer/,
  );
});

test("runner: per-request timeout and errors are recorded per model/case", async () => {
  const provider: Provider = {
    kind: "mock",
    listModels: async () => [],
    complete: async (request: CompletionRequest): Promise<CompletionResponse> => {
      if (request.model === "m:hang") {
        return await new Promise<CompletionResponse>(() => {});
      }
      if (request.model === "m:boom") {
        throw new Error("boom provider failure");
      }
      return {
        text: '@H=1|f=coder|t=arch|id=tbl_row_col_mismatch|op=ERR|p=2|m=min|d=m>m|err=E_SCHEMA|msg="E_SCHEMA"',
        usage: null,
        status: 200,
        finishReason: "stop",
        error: null,
        errorKind: null,
        attempts: 1,
      };
    },
  };
  const models: ModelInfo[] = [
    { id: "m:ok", name: "m:ok" },
    { id: "m:boom", name: "m:boom" },
    { id: "m:hang", name: "m:hang" },
  ];
  const cases = [byId(generateCases(), "tbl_row_col_mismatch")];
  const results = await runMatrix({
    provider,
    models,
    cases,
    concurrency: 3,
    timeoutMs: 25,
  });
  assert.equal(results.length, 3);

  const ok = results.find((result) => result.model === "m:ok");
  const boom = results.find((result) => result.model === "m:boom");
  const hang = results.find((result) => result.model === "m:hang");
  assert.ok(ok && boom && hang);
  assert.equal(ok.error, null);
  assert.ok(ok.responseText?.includes("op=ERR"));
  assert.ok(boom.error?.includes("boom provider failure"));
  assert.equal(boom.responseText, null);
  assert.ok(hang.error?.includes("timeout after 25ms"));
  assert.equal(hang.responseText, null);
  assert.ok(hang.latencyMs >= 15);
});

test("runner: live provider parses injected fetch responses without network", async () => {
  const calls: Array<{
    url: string;
    method: string;
    auth: string | undefined;
    body: string;
  }> = [];
  const fakeFetch = (async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = typeof init?.body === "string" ? init.body : "";
    calls.push({
      url,
      method: init?.method ?? "GET",
      auth: headers["Authorization"],
      body,
    });
    if (url === `${OPENROUTER_BASE_URL}/models`) {
      return new Response(
        JSON.stringify({
          data: [
            {
              id: "live/model-a",
              name: "Model A",
              context_length: 4096,
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    assert.ok(url === `${OPENROUTER_BASE_URL}/chat/completions`);
    const payload = JSON.parse(body) as { model?: string };
    if (payload.model === "live/model-a") {
      return new Response(
        JSON.stringify({
          choices: [
            { message: { content: "wave ok" }, finish_reason: "stop" },
          ],
          usage: {
            prompt_tokens: 10,
            completion_tokens: 5,
            total_tokens: 15,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (payload.model === "live/model-502") {
      return new Response("bad gateway", { status: 502 });
    }
    if (payload.model === "live/model-down") {
      throw new Error("network down");
    }
    return new Response("missing", { status: 404 });
  }) as typeof fetch;

  const offlineFixtureCredential = "offline-dummy-credential";
  const provider = createLiveProvider({
    apiKey: offlineFixtureCredential,
    fetchImpl: fakeFetch,
    timeoutMs: 500,
    maxAttempts: 1,
  });
  const catalog = await provider.listModels();
  assert.equal(catalog.length, 1);
  assert.equal(catalog[0]?.id, "live/model-a");
  assert.equal(catalog[0]?.contextLength, 4096);
  assert.equal(calls[0]?.url, `${OPENROUTER_BASE_URL}/models`);
  assert.equal(calls[0]?.method, "GET");

  const models: ModelInfo[] = [
    { id: "live/model-a", name: "Model A" },
    { id: "live/model-502", name: "Model 502" },
    { id: "live/model-404", name: "Model 404" },
    { id: "live/model-down", name: "Model down" },
  ];
  const cases = [byId(generateCases(), "tbl_row_col_mismatch")];
  const results = await runMatrix({
    provider,
    models,
    cases,
    concurrency: 2,
    timeoutMs: 500,
  });

  const good = results.find((result) => result.model === "live/model-a");
  const badGateway = results.find((result) => result.model === "live/model-502");
  const notFound = results.find((result) => result.model === "live/model-404");
  const down = results.find((result) => result.model === "live/model-down");
  assert.ok(good && badGateway && notFound && down);

  assert.equal(good.error, null);
  assert.equal(good.responseText, "wave ok");
  assert.equal(good.usage?.promptTokens, 10);
  assert.equal(good.usage?.completionTokens, 5);
  assert.equal(good.usage?.totalTokens, 15);
  assert.equal(good.status, 200);
  assert.equal(good.finishReason, "stop");

  assert.ok(badGateway.error?.includes("HTTP 502"));
  assert.ok(badGateway.responseText?.includes("bad gateway"));
  assert.equal(badGateway.status, 502);

  assert.ok(notFound.error?.includes("HTTP 404"));
  assert.equal(notFound.status, 404);

  assert.ok(down.error?.includes("network down"));
  assert.equal(down.status, null);
  assert.equal(down.responseText, null);

  const chatCalls = calls.filter((call) => call.url.endsWith("/chat/completions"));
  assert.equal(chatCalls.length, 4);
  for (const call of chatCalls) {
    assert.equal(call.method, "POST");
    assert.equal(call.auth, `Bearer ${offlineFixtureCredential}`);
    assert.ok(call.body.includes("MW v1.3.0"));
  }
});

test("runner: --reasoning off sends reasoning.enabled=false, default omits it", async () => {
  const bodies: Record<string, unknown>[] = [];
  const fakeFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: "@H=1|f=coder|t=arch|id=x|op=OK|p=2|m=std|d=m>m|sum=\"ok\"" }, finish_reason: "stop" }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
  const item = byId(generateCases(), "tbl_row_col_mismatch");
  const request: CompletionRequest = {
    model: "live/reasoner",
    case: item,
    systemPrompt: "sys",
    prompt: "user",
    maxTokens: 400,
    temperature: 0,
  };

  const offProvider = createLiveProvider({ apiKey: "k", fetchImpl: fakeFetch, timeoutMs: 500, maxAttempts: 1, reasoning: "off" });
  await offProvider.complete(request);
  assert.deepEqual(bodies[0]?.["reasoning"], { enabled: false });

  const defaultProvider = createLiveProvider({ apiKey: "k", fetchImpl: fakeFetch, timeoutMs: 500, maxAttempts: 1 });
  await defaultProvider.complete(request);
  assert.equal(Object.hasOwn(bodies[1] ?? {}, "reasoning"), false);
});

test("runner: reasoningByModel overrides reasoning per model", async () => {
  const bodies: Record<string, unknown>[] = [];
  const fakeFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: "@H=1|f=coder|t=arch|id=x|op=OK|p=2|m=std|d=m>m|sum=\"ok\"" }, finish_reason: "stop" }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
  const item = byId(generateCases(), "tbl_row_col_mismatch");
  const base = {
    case: item,
    systemPrompt: "sys",
    prompt: "user",
    maxTokens: 400,
    temperature: 0,
  };

  const provider = createLiveProvider({
    apiKey: "k",
    fetchImpl: fakeFetch,
    timeoutMs: 500,
    maxAttempts: 1,
    reasoning: "off",
    reasoningByModel: { "live/keep": "default" },
  });
  await provider.complete({ ...base, model: "live/keep" });
  assert.equal(Object.hasOwn(bodies[0] ?? {}, "reasoning"), false);

  await provider.complete({ ...base, model: "live/plain" });
  assert.deepEqual(bodies[1]?.["reasoning"], { enabled: false });
});
