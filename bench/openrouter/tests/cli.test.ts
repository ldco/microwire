// CLI tests: reports, subprocess entry from repo root, offline dry-run,
// live gating, injected live fetch and argument validation.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runCli } from "../src/cli.ts";
import { buildPrompt, generateCases } from "../src/generator.ts";
import { OPENROUTER_BASE_URL } from "../src/runner.ts";
import type { BenchReport } from "../src/report.ts";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = path.resolve(TEST_DIR, "..");
const REPO_ROOT = path.resolve(PACKAGE_DIR, "..", "..");
const FIXED_NOW = new Date("2026-12-18T00:00:00.000Z");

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

async function tempDir(): Promise<string> {
  return await mkdtemp(path.join(tmpdir(), "mw-openrouter-test-"));
}

function runSubprocess(
  file: string,
  args: readonly string[],
  cwd: string,
): Promise<{
  error: (Error & { code?: number | string }) | null;
  stdout: string;
  stderr: string;
}> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { cwd, env: process.env, timeout: 30_000, encoding: "utf8" },
      (error, stdout, stderr) => {
        resolve({ error, stdout, stderr });
      },
    );
  });
}

function linesSink(): { lines: string[]; write: (line: string) => void } {
  const lines: string[] = [];
  return { lines, write: (line: string) => lines.push(line) };
}

test("cli: mock run writes non-empty JSON and Markdown reports offline", async () => {
  const outDir = await tempDir();
  try {
    const stdout = linesSink();
    const stderr = linesSink();
    const outcome = await withPoisonedFetch(() =>
      runCli(
        [
          "--mock",
          "--out",
          outDir,
          "--models",
          "mock:strict,mock:heroic",
          "--cases",
          "tbl_row_col_mismatch,escaped_quotes_backslash",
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
    assert.ok(outcome.report !== null);
    assert.equal(outcome.files.length, 2);

    const entries = await readdir(outDir);
    const jsonFiles = entries.filter((name) => name.endsWith(".json"));
    const mdFiles = entries.filter((name) => name.endsWith(".md"));
    assert.equal(jsonFiles.length, 1);
    assert.equal(mdFiles.length, 1);

    const jsonText = await readFile(path.join(outDir, jsonFiles[0]!), "utf8");
    const mdText = await readFile(path.join(outDir, mdFiles[0]!), "utf8");
    assert.ok(jsonText.length > 100);
    assert.ok(mdText.length > 100);

    const report = JSON.parse(jsonText) as BenchReport;
    assert.equal(report.schemaVersion, 1);
    assert.equal(report.mode, "run");
    assert.equal(report.provider, "mock");
    assert.equal(report.cases.length, 2);
    assert.equal(report.results.length, 4);
    assert.deepEqual(report.plan.models, ["mock:strict", "mock:heroic"]);
    assert.equal(report.plan.plannedRequests, 4);
    assert.equal(report.plan.modelListSource, "mock_catalog");
    assert.ok(report.audit !== null);

    for (const result of report.results) {
      assert.equal(result.error, null);
      assert.ok(typeof result.responseText === "string" && result.responseText.length > 0);
      assert.ok(result.usage !== null);
      assert.ok(typeof result.latencyMs === "number" && result.latencyMs >= 0);
    }

    const strict = report.audit.summary.find((row) => row.model === "mock:strict");
    const heroic = report.audit.summary.find((row) => row.model === "mock:heroic");
    assert.ok(strict && heroic);
    assert.equal(strict.verdict, "conformant");
    assert.equal(strict.totalFindings, 0);
    assert.equal(heroic.verdict, "violation");
    assert.equal(heroic.findingsByRule["R01_MISSING_EXPECTED_ERR"], 1);
    assert.equal(heroic.findingsByRule["R03_HEROIC_ANSWER"], 1);

    assert.ok(mdText.includes("# Microwire v1.3.0 OpenRouter bench report"));
    assert.ok(mdText.includes("## Summary"));
    assert.ok(mdText.includes("R01_MISSING_EXPECTED_ERR"));
    assert.ok(mdText.includes("mock:strict"));
    assert.ok(stdout.lines.some((line) => line.startsWith("reports: ")));
    assert.ok(stdout.lines.some((line) => line.includes("audit mock:strict")));
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});

test("cli: entrypoint runs from repo root via node and produces reports", async () => {
  const outDir = await tempDir();
  try {
    const cliPath = path.join(PACKAGE_DIR, "src", "cli.ts");
    const run = await runSubprocess(
      process.execPath,
      [
        cliPath,
        "--mock",
        "--out",
        outDir,
        "--models",
        "mock:strict",
        "--cases",
        "unclosed_quote",
      ],
      REPO_ROOT,
    );
    assert.equal(run.error, null);
    assert.equal(run.stderr, "");
    assert.ok(run.stdout.includes("results: 1"));
    assert.ok(run.stdout.includes("reports: "));

    const entries = await readdir(outDir);
    const jsonFile = entries.find((name) => name.endsWith(".json"));
    const mdFile = entries.find((name) => name.endsWith(".md"));
    assert.ok(jsonFile && mdFile);
    const jsonText = await readFile(path.join(outDir, jsonFile), "utf8");
    const mdText = await readFile(path.join(outDir, mdFile), "utf8");
    assert.ok(mdText.length > 0);
    const report = JSON.parse(jsonText) as BenchReport;
    assert.equal(report.provider, "mock");
    assert.equal(report.results.length, 1);
    const result = report.results[0];
    assert.ok(result);
    assert.equal(result.model, "mock:strict");
    assert.equal(result.caseId, "unclosed_quote");
    assert.equal(result.error, null);
    assert.ok(result.responseText?.includes("op=ERR"));
    assert.ok(result.responseText?.includes("err=E_PARSE"));
    assert.equal(report.audit?.summary[0]?.totalFindings, 0);
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});

test("cli: dry-run prints the plan and never calls fetch", async () => {
  const mockOut = await tempDir();
  const liveOut = await tempDir();
  const liveNoModelsOut = await tempDir();
  try {
    await withPoisonedFetch(async () => {
      const mockStdout = linesSink();
      const mockStderr = linesSink();
      const mockOutcome = await runCli(
        ["--dry-run", "--out", mockOut],
        {
          cwd: PACKAGE_DIR,
          env: {},
          stdout: mockStdout.write,
          stderr: mockStderr.write,
          fetchImpl: undefined,
          now: () => FIXED_NOW,
        },
      );
      assert.equal(mockOutcome.exitCode, 0);
      assert.deepEqual(mockStderr.lines, []);
      const mockText = mockStdout.lines.join("\n");
      assert.ok(mockText.includes("dry-run: no network requests will be made"));
      assert.ok(mockText.includes("provider: mock"));
      assert.ok(mockText.includes("mock:strict"));
      assert.ok(mockText.includes("planned requests: 60"));
      const mockReport = mockOutcome.report;
      assert.ok(mockReport);
      assert.equal(mockReport.mode, "dry-run");
      assert.equal(mockReport.provider, "mock");
      assert.equal(mockReport.results.length, 0);
      assert.equal(mockReport.audit, null);
      assert.equal(mockReport.cases.length, 15);
      assert.equal(mockReport.plan.plannedRequests, 60);
      assert.equal(mockReport.plan.models.length, 4);
      const mockFiles = await readdir(mockOut);
      assert.ok(mockFiles.some((name) => name.endsWith(".json")));
      assert.ok(mockFiles.some((name) => name.endsWith(".md")));

      const liveStdout = linesSink();
      const liveStderr = linesSink();
      const liveOutcome = await runCli(
        [
          "--live",
          "--dry-run",
          "--models",
          "openai/gpt-4o",
          "--cases",
          "unclosed_quote",
          "--out",
          liveOut,
        ],
        {
          cwd: PACKAGE_DIR,
          env: {},
          stdout: liveStdout.write,
          stderr: liveStderr.write,
          fetchImpl: undefined,
          now: () => FIXED_NOW,
        },
      );
      assert.equal(liveOutcome.exitCode, 0);
      assert.deepEqual(liveStderr.lines, []);
      assert.ok(liveStdout.lines.join("\n").includes("planned requests: 1"));
      const liveReport = liveOutcome.report;
      assert.ok(liveReport);
      assert.equal(liveReport.provider, "live");
      assert.equal(liveReport.mode, "dry-run");
      assert.deepEqual(liveReport.plan.models, ["openai/gpt-4o"]);
      assert.equal(liveReport.plan.modelListSource, "explicit_models");
      assert.equal(liveReport.plan.plannedRequests, 1);

      const unknownStdout = linesSink();
      const unknownStderr = linesSink();
      const unknownOutcome = await runCli(
        ["--live", "--dry-run", "--out", liveNoModelsOut],
        {
          cwd: PACKAGE_DIR,
          env: {},
          stdout: unknownStdout.write,
          stderr: unknownStderr.write,
          fetchImpl: undefined,
          now: () => FIXED_NOW,
        },
      );
      assert.equal(unknownOutcome.exitCode, 0);
      assert.deepEqual(unknownStderr.lines, []);
      assert.ok(
        unknownStdout.lines.join("\n").includes("depends on live model list"),
      );
      const unknownReport = unknownOutcome.report;
      assert.ok(unknownReport);
      assert.equal(unknownReport.plan.plannedRequests, null);
      assert.equal(unknownReport.plan.modelListSource, "not_fetched_dry_run");
      assert.deepEqual(unknownReport.plan.models, []);
    });
  } finally {
    await rm(mockOut, { recursive: true, force: true });
    await rm(liveOut, { recursive: true, force: true });
    await rm(liveNoModelsOut, { recursive: true, force: true });
  }
});

test("cli: live run requires OPENROUTER_API_KEY and stays offline without it", async () => {
  const outDir = await tempDir();
  try {
    const stdout = linesSink();
    const stderr = linesSink();
    const outcome = await withPoisonedFetch(() =>
      runCli(["--live", "--out", outDir], {
        cwd: PACKAGE_DIR,
        env: {},
        stdout: stdout.write,
        stderr: stderr.write,
        fetchImpl: undefined,
        now: () => FIXED_NOW,
      }),
    );
    assert.equal(outcome.exitCode, 1);
    assert.deepEqual(outcome.files, []);
    assert.equal(outcome.report, null);
    assert.ok(stderr.lines.join("\n").includes("OPENROUTER_API_KEY"));
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});

test("cli: live run with injected fetch uses env key without leaking it", async () => {
  const outDir = await tempDir();
  try {
    const offlineCredential = "offline-dummy-credential";
    const calls: Array<{ url: string; auth: string | undefined }> = [];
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
      calls.push({ url, auth: headers["Authorization"] });
      if (url === `${OPENROUTER_BASE_URL}/models`) {
        return new Response(
          JSON.stringify({
            data: [{ id: "fake/model", name: "Fake Model" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      assert.equal(url, `${OPENROUTER_BASE_URL}/chat/completions`);
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content:
                  '@H=1|f=coder|t=arch|id=unclosed_quote|op=ERR|p=2|m=min|d=m>m|err=E_PARSE|msg="E_PARSE"',
              },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const stdout = linesSink();
    const stderr = linesSink();
    const outcome = await runCli(
      [
        "--live",
        "--models",
        "fake/model",
        "--cases",
        "unclosed_quote",
        "--out",
        outDir,
      ],
      {
        cwd: PACKAGE_DIR,
        env: { OPENROUTER_API_KEY: offlineCredential },
        stdout: stdout.write,
        stderr: stderr.write,
        fetchImpl: fakeFetch,
        now: () => FIXED_NOW,
      },
    );
    assert.equal(outcome.exitCode, 0);
    assert.deepEqual(stderr.lines, []);
    assert.ok(outcome.report !== null);
    assert.equal(outcome.report.provider, "live");
    assert.equal(outcome.report.results.length, 1);
    const result = outcome.report.results[0];
    assert.ok(result);
    assert.equal(result.error, null);
    assert.ok(result.responseText?.includes("err=E_PARSE"));
    assert.equal(result.usage?.totalTokens, 30);
    assert.equal(outcome.report.audit?.summary[0]?.totalFindings, 0);
    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.url, `${OPENROUTER_BASE_URL}/models`);
    assert.equal(calls[1]?.url, `${OPENROUTER_BASE_URL}/chat/completions`);
    assert.equal(calls[1]?.auth, `Bearer ${offlineCredential}`);

    const stdoutText = stdout.lines.join("\n");
    assert.ok(!stdoutText.includes(offlineCredential));
    const entries = await readdir(outDir);
    for (const name of entries) {
      const content = await readFile(path.join(outDir, name), "utf8");
      assert.ok(
        !content.includes(offlineCredential),
        `credential leaked into ${name}`,
      );
    }
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});

test("cli: live --gate passes per-model reasoning overrides to the provider", async () => {
  const outDir = await tempDir();
  const configPath = path.join(outDir, "gate-config.json");
  try {
    await writeFile(
      configPath,
      JSON.stringify({
        thresholds: [
          {
            tier: "tier1",
            suite: "all",
            pass_min: 0.9,
            err_exact_min: 1,
            leak_max: 0,
            invent_max: 0,
            tag_min: 0.9,
            tsc_min: 1,
          },
        ],
        models: [
          { model_id: "fake/keep", tier: "tier1", reasoning: "default" },
          { model_id: "fake/plain", tier: "tier1" },
        ],
      }),
      "utf8",
    );
    const bodies: Array<Record<string, unknown>> = [];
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
      if (url === `${OPENROUTER_BASE_URL}/models`) {
        return new Response(
          JSON.stringify({
            data: [
              { id: "fake/keep", name: "Keep" },
              { id: "fake/plain", name: "Plain" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      assert.equal(url, `${OPENROUTER_BASE_URL}/chat/completions`);
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content:
                  '@H=1|f=coder|t=arch|id=unclosed_quote|op=ERR|p=2|m=min|d=m>m|err=E_PARSE|msg="E_PARSE"',
              },
              finish_reason: "stop",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const stderr = linesSink();
    const outcome = await runCli(
      [
        "--live",
        "--gate",
        "--runs-per-case",
        "2",
        "--reasoning",
        "off",
        "--gate-config",
        configPath,
        "--models",
        "fake/keep,fake/plain",
        "--cases",
        "unclosed_quote",
        "--out",
        outDir,
      ],
      {
        cwd: PACKAGE_DIR,
        env: { OPENROUTER_API_KEY: "offline-dummy-credential" },
        stdout: linesSink().write,
        stderr: stderr.write,
        fetchImpl: fakeFetch,
        now: () => FIXED_NOW,
      },
    );
    assert.equal(outcome.exitCode, 0);
    assert.deepEqual(stderr.lines, []);
    const keepBodies = bodies.filter((body) => body["model"] === "fake/keep");
    const plainBodies = bodies.filter((body) => body["model"] === "fake/plain");
    assert.equal(keepBodies.length, 2);
    assert.equal(plainBodies.length, 2);
    for (const body of keepBodies) {
      assert.equal(Object.hasOwn(body, "reasoning"), false);
    }
    for (const body of plainBodies) {
      assert.deepEqual(body["reasoning"], { enabled: false });
    }
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});

test("cli: --prompt raw sends packet only and --system overrides system prompt", async () => {
  const rawOut = await tempDir();
  const systemOut = await tempDir();
  const coreOut = await tempDir();
  try {
    const offlineCredential = "offline-dummy-credential";
    const requests: Array<{
      messages?: Array<{ role: string; content: string }>;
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
      if (url === `${OPENROUTER_BASE_URL}/models`) {
        return new Response(
          JSON.stringify({
            data: [{ id: "fake/model", name: "Fake Model" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      assert.equal(url, `${OPENROUTER_BASE_URL}/chat/completions`);
      requests.push(JSON.parse(String(init?.body)) as (typeof requests)[number]);
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content:
                  '@H=1|f=coder|t=arch|id=unclosed_quote|op=ERR|p=2|m=min|d=m>m|err=E_PARSE|msg="E_PARSE"',
              },
              finish_reason: "stop",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const item = generateCases().find(
      (entry) => entry.id === "unclosed_quote",
    );
    assert.ok(item);

    const rawStdout = linesSink();
    const rawStderr = linesSink();
    const rawOutcome = await runCli(
      [
        "--live",
        "--models",
        "fake/model",
        "--cases",
        "unclosed_quote",
        "--prompt",
        "raw",
        "--out",
        rawOut,
      ],
      {
        cwd: PACKAGE_DIR,
        env: { OPENROUTER_API_KEY: offlineCredential },
        stdout: rawStdout.write,
        stderr: rawStderr.write,
        fetchImpl: fakeFetch,
        now: () => FIXED_NOW,
      },
    );
    assert.equal(rawOutcome.exitCode, 0);
    assert.deepEqual(rawStderr.lines, []);
    assert.ok(rawOutcome.report !== null);
    assert.equal(rawOutcome.report.config.promptMode, "raw");
    assert.ok(rawStdout.lines.includes("prompt_mode: raw"));
    assert.deepEqual(requests[0]?.messages, [
      { role: "user", content: item.packet },
    ]);

    const systemStdout = linesSink();
    const systemStderr = linesSink();
    const systemOutcome = await runCli(
      [
        "--live",
        "--models",
        "fake/model",
        "--cases",
        "unclosed_quote",
        "--system",
        "CUSTOM SYSTEM",
        "--out",
        systemOut,
      ],
      {
        cwd: PACKAGE_DIR,
        env: { OPENROUTER_API_KEY: offlineCredential },
        stdout: systemStdout.write,
        stderr: systemStderr.write,
        fetchImpl: fakeFetch,
        now: () => FIXED_NOW,
      },
    );
    assert.equal(systemOutcome.exitCode, 0);
    assert.deepEqual(systemStderr.lines, []);
    assert.ok(systemOutcome.report !== null);
    assert.equal(systemOutcome.report.config.promptMode, "framed");
    assert.ok(systemStdout.lines.includes("prompt_mode: framed"));
    assert.deepEqual(requests[1]?.messages, [
      { role: "system", content: "CUSTOM SYSTEM" },
      { role: "user", content: buildPrompt(item) },
    ]);

    const coreStdout = linesSink();
    const coreStderr = linesSink();
    const coreOutcome = await runCli(
      [
        "--live",
        "--models",
        "fake/model",
        "--cases",
        "unclosed_quote",
        "--prompt",
        "core",
        "--out",
        coreOut,
      ],
      {
        cwd: PACKAGE_DIR,
        env: { OPENROUTER_API_KEY: offlineCredential },
        stdout: coreStdout.write,
        stderr: coreStderr.write,
        fetchImpl: fakeFetch,
        now: () => FIXED_NOW,
      },
    );
    assert.equal(coreOutcome.exitCode, 0);
    assert.deepEqual(coreStderr.lines, []);
    assert.ok(coreOutcome.report !== null);
    assert.equal(coreOutcome.report.config.promptMode, "core");
    assert.ok(coreStdout.lines.includes("prompt_mode: core"));
    const coreText = await readFile(path.join(REPO_ROOT, "docs", "CORE.md"), "utf8");
    const coreMessages = requests[2]?.messages;
    assert.ok(coreMessages !== undefined && coreMessages.length === 1);
    assert.equal(coreMessages[0]?.role, "user");
    const coreContent = coreMessages[0]?.content ?? "";
    assert.ok(coreContent.startsWith(coreText));
    assert.equal(
      coreContent.slice(coreText.length, coreText.length + 2),
      "\n\n",
    );
    assert.equal(coreContent.slice(coreText.length + 2), item.packet);
  } finally {
    await rm(rawOut, { recursive: true, force: true });
    await rm(systemOut, { recursive: true, force: true });
    await rm(coreOut, { recursive: true, force: true });
  }
});

test("cli: live report separates ok audit, errors by type and unsupported/no_data", async () => {
  const outDir = await tempDir();
  try {
    const offlineCredential = "offline-dummy-credential";
    const chatModels: string[] = [];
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
      if (url === `${OPENROUTER_BASE_URL}/models`) {
        return new Response(
          JSON.stringify({
            data: [
              { id: "fake/ok", name: "Fake OK" },
              { id: "fake/tool400", name: "Fake tool 400" },
              { id: "fake/railer", name: "Fake railer" },
              { id: "fake/excluded", name: "Fake excluded" },
              { id: "scaledown/toolcall:free", name: "Scaledown toolcall" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      assert.equal(url, `${OPENROUTER_BASE_URL}/chat/completions`);
      const body =
        typeof init?.body === "string" ? (JSON.parse(init.body) as { model?: string }) : {};
      const model = body.model ?? "";
      chatModels.push(model);
      if (model === "fake/ok") {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content:
                    '@H=1|f=coder|t=arch|id=unclosed_quote|op=ERR|p=2|m=min|d=m>m|err=E_PARSE|msg="E_PARSE"',
                },
                finish_reason: "stop",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (model === "fake/tool400") {
        return new Response(
          JSON.stringify({
            error: {
              message: "The toolcall model requires a non-empty 'tools' array",
            },
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("server exploded", { status: 500 });
    }) as typeof fetch;

    const stdout = linesSink();
    const stderr = linesSink();
    const outcome = await runCli(
      [
        "--live",
        "--models",
        "fake/ok,fake/tool400,fake/railer,fake/excluded,scaledown/toolcall:free",
        "--exclude",
        "excluded",
        "--max-retries",
        "1",
        "--cases",
        "unclosed_quote",
        "--out",
        outDir,
      ],
      {
        cwd: PACKAGE_DIR,
        env: { OPENROUTER_API_KEY: offlineCredential },
        stdout: stdout.write,
        stderr: stderr.write,
        fetchImpl: fakeFetch,
        now: () => FIXED_NOW,
      },
    );
    assert.equal(outcome.exitCode, 0);
    assert.deepEqual(stderr.lines, []);
    const report = outcome.report;
    assert.ok(report !== null);
    assert.equal(report.config.freeRpm, 20);
    assert.equal(report.config.maxRetries, 1);
    assert.deepEqual(report.config.exclude, ["excluded"]);
    assert.deepEqual(report.plan.models, ["fake/ok", "fake/tool400", "fake/railer"]);
    const skipped = report.plan.skipped;
    assert.equal(skipped.length, 2);
    assert.ok(skipped.some((item) => item.id === "fake/excluded" && item.reason.includes("--exclude")));
    assert.ok(
      skipped.some(
        (item) =>
          item.id === "scaledown/toolcall:free" &&
          item.reason.includes("toolcall"),
      ),
    );
    assert.deepEqual(chatModels.sort(), ["fake/ok", "fake/railer", "fake/tool400"]);

    const summary = report.summary;
    assert.ok(summary !== null);
    assert.equal(summary.requests_total, 3);
    assert.equal(summary.ok, 1);
    assert.equal(summary.errors_total, 2);
    assert.equal(summary.errors_by_type["unsupported"], 1);
    assert.equal(summary.errors_by_type["server_error"], 1);
    assert.equal(summary.errors_by_type["rate_limit"], 0);
    assert.deepEqual(summary.unsupported_models, ["fake/tool400"]);
    assert.equal(summary.audit.cases, 1);

    assert.ok(report.audit !== null);
    const rows = new Map(report.audit.summary.map((row) => [row.model, row]));
    assert.equal(rows.get("fake/ok")?.verdict, "conformant");
    assert.equal(rows.get("fake/tool400")?.verdict, "no_data");
    assert.equal(rows.get("fake/railer")?.verdict, "no_data");
    assert.equal(report.audit.perCase.length, 1);

    const entries = await readdir(outDir);
    const jsonFile = entries.find((name) => name.endsWith(".json"));
    const mdFile = entries.find((name) => name.endsWith(".md"));
    assert.ok(jsonFile && mdFile);
    const jsonText = await readFile(path.join(outDir, jsonFile), "utf8");
    const mdText = await readFile(path.join(outDir, mdFile), "utf8");
    const parsed = JSON.parse(jsonText) as BenchReport;
    assert.equal(parsed.summary?.requests_total, 3);
    assert.equal(parsed.summary?.ok, 1);
    assert.equal(parsed.summary?.errors_by_type["unsupported"], 1);
    assert.ok(mdText.includes("- requests_total: 3"));
    assert.ok(mdText.includes("- ok: 1"));
    assert.ok(mdText.includes("errors_by_type:"));
    assert.ok(mdText.includes("unsupported=1"));
    assert.ok(mdText.includes("## Skipped / unsupported models"));
    assert.ok(mdText.includes("scaledown/toolcall:free"));
    assert.ok(mdText.includes("no_data"));

    const stdoutText = stdout.lines.join("\n");
    assert.ok(stdoutText.includes("requests_total: 3, ok: 1, errors: 2"));
    assert.ok(stdoutText.includes("errors by type: unsupported=1, server_error=1"));
    assert.ok(stdoutText.includes("skipped models (2)"));
    assert.ok(!stdoutText.includes(offlineCredential));
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});

test("cli: --reaudit recomputes a saved report offline with before/after counts", async () => {
  const outDir = await tempDir();
  const fixture = path.join(TEST_DIR, "fixtures", "reaudit-legacy-report.json");
  try {
    const stdout = linesSink();
    const stderr = linesSink();
    const outcome = await withPoisonedFetch(() =>
      runCli(["--reaudit", fixture, "--out", outDir], {
        cwd: PACKAGE_DIR,
        env: {},
        stdout: stdout.write,
        stderr: stderr.write,
        fetchImpl: undefined,
        now: () => FIXED_NOW,
      }),
    );
    assert.equal(outcome.exitCode, 0);
    assert.deepEqual(stderr.lines, []);
    assert.ok(outcome.report !== null);
    assert.equal(outcome.files.length, 2);

    const stdoutText = stdout.lines.join("\n");
    assert.ok(stdoutText.includes("findings before: 3"));
    assert.ok(
      stdoutText.includes(
        "findings before by rule: R04_OUTSIDE_CTX_LEAK=1, R05_INVENTED_NUMBER=1, R06_VERDICT_SOFTENING=1",
      ),
    );
    assert.ok(stdoutText.includes("findings after: 0"));
    assert.ok(stdoutText.includes("findings after by rule: (none)"));
    assert.ok(stdoutText.includes("audit fixture/model: verdict=conformant"));
    assert.ok(stdoutText.includes("reports: "));

    const entries = await readdir(outDir);
    const jsonFile = entries.find((name) => name.endsWith(".json"));
    const mdFile = entries.find((name) => name.endsWith(".md"));
    assert.ok(jsonFile && mdFile);
    assert.ok(jsonFile.startsWith("report-reaudit-live-"));
    assert.ok(mdFile.startsWith("report-reaudit-live-"));

    const jsonText = await readFile(path.join(outDir, jsonFile), "utf8");
    const mdText = await readFile(path.join(outDir, mdFile), "utf8");
    const report = JSON.parse(jsonText) as BenchReport;
    assert.equal(report.mode, "reaudit");
    assert.equal(report.provider, "live");
    assert.equal(report.reauditOf, fixture);
    assert.equal(report.results.length, 3);
    assert.equal(report.cases.length, 3);
    assert.equal(report.summary?.audit.cases, 3);
    assert.ok(report.audit !== null);
    assert.equal(report.audit.perCase.length, 3);
    assert.equal(report.audit.ruleTotals["R04_OUTSIDE_CTX_LEAK"], 0);
    assert.equal(report.audit.ruleTotals["R05_INVENTED_NUMBER"], 0);
    assert.equal(report.audit.ruleTotals["R06_VERDICT_SOFTENING"], 0);
    assert.equal(report.audit.summary[0]?.verdict, "conformant");
    assert.equal(report.audit.summary[0]?.totalFindings, 0);
    assert.ok(mdText.includes("- Mode: reaudit"));
    assert.ok(mdText.includes(`- Reaudit of: ${fixture}`));
    assert.ok(mdText.includes("| fixture/model | conformant | 3 | 0 | 0 |"));
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});

test("cli: --reaudit accepts a minimal results-only report and falls back to generated cases", async () => {
  const workDir = await tempDir();
  const outDir = await tempDir();
  try {
    const minimalPath = path.join(workDir, "minimal-report.json");
    await writeFile(
      minimalPath,
      JSON.stringify({
        results: [
          {
            model: "minimal/model",
            caseId: "tbl_row_col_mismatch",
            responseText:
              '@H=1|f=coder|t=arch|id=tbl_row_col_mismatch|op=ERR|p=2|m=std|d=m>m|err=E_SCHEMA|msg="Row R01 has 2 cells but 3 columns declared"',
            status: 200,
            error: null,
          },
        ],
      }),
      "utf8",
    );
    const stdout = linesSink();
    const stderr = linesSink();
    const outcome = await withPoisonedFetch(() =>
      runCli(["--reaudit", minimalPath, "--out", outDir], {
        cwd: PACKAGE_DIR,
        env: {},
        stdout: stdout.write,
        stderr: stderr.write,
        fetchImpl: undefined,
        now: () => FIXED_NOW,
      }),
    );
    assert.equal(outcome.exitCode, 0);
    assert.deepEqual(stderr.lines, []);
    const stdoutText = stdout.lines.join("\n");
    assert.ok(stdoutText.includes("cases: 15"));
    assert.ok(stdoutText.includes("results: 1"));
    assert.ok(stdoutText.includes("findings before: (not recorded in source report)"));
    assert.ok(stdoutText.includes("findings after: 0"));
    assert.ok(outcome.report !== null);
    assert.equal(outcome.report.mode, "reaudit");
    assert.equal(outcome.report.provider, "mock");
    assert.equal(outcome.report.cases.length, 15);
    assert.equal(outcome.report.audit?.ruleTotals["R05_INVENTED_NUMBER"], 0);
    assert.equal(outcome.report.audit?.summary[0]?.verdict, "conformant");
  } finally {
    await rm(workDir, { recursive: true, force: true });
    await rm(outDir, { recursive: true, force: true });
  }
});

test("cli: --reaudit fails clearly for unreadable, invalid or malformed reports", async () => {
  const workDir = await tempDir();
  const outDir = await tempDir();
  try {
    const missingPath = path.join(workDir, "no-such-report.json");
    const missingStdout = linesSink();
    const missingStderr = linesSink();
    const missing = await withPoisonedFetch(() =>
      runCli(["--reaudit", missingPath, "--out", outDir], {
        cwd: PACKAGE_DIR,
        env: {},
        stdout: missingStdout.write,
        stderr: missingStderr.write,
        fetchImpl: undefined,
        now: () => FIXED_NOW,
      }),
    );
    assert.equal(missing.exitCode, 1);
    assert.ok(missingStderr.lines.join("\n").includes("cannot read --reaudit report"));

    const invalidPath = path.join(workDir, "invalid-json.json");
    await writeFile(invalidPath, "{not json", "utf8");
    const invalidStderr = linesSink();
    const invalid = await withPoisonedFetch(() =>
      runCli(["--reaudit", invalidPath, "--out", outDir], {
        cwd: PACKAGE_DIR,
        env: {},
        stdout: linesSink().write,
        stderr: invalidStderr.write,
        fetchImpl: undefined,
        now: () => FIXED_NOW,
      }),
    );
    assert.equal(invalid.exitCode, 1);
    assert.ok(invalidStderr.lines.join("\n").includes("is not valid JSON"));

    const malformedPath = path.join(workDir, "malformed-report.json");
    await writeFile(
      malformedPath,
      JSON.stringify({ results: [{ model: "m", caseId: "no_such_case", responseText: "x", status: 200, error: null }] }),
      "utf8",
    );
    const malformedStderr = linesSink();
    const malformed = await withPoisonedFetch(() =>
      runCli(["--reaudit", malformedPath, "--out", outDir], {
        cwd: PACKAGE_DIR,
        env: {},
        stdout: linesSink().write,
        stderr: malformedStderr.write,
        fetchImpl: undefined,
        now: () => FIXED_NOW,
      }),
    );
    assert.equal(malformed.exitCode, 1);
    assert.ok(malformedStderr.lines.join("\n").includes("is not in cases[]"));
  } finally {
    await rm(workDir, { recursive: true, force: true });
    await rm(outDir, { recursive: true, force: true });
  }
});

test("cli: argument validation errors exit with code 2", async () => {
  const outDir = await tempDir();
  const fixture = path.join(TEST_DIR, "fixtures", "reaudit-legacy-report.json");
  try {
    const cases: Array<{ args: string[]; expect: string }> = [
      { args: ["--mock", "--live"], expect: "mutually exclusive" },
      { args: ["--limit", "0"], expect: "positive integer" },
      { args: ["--concurrency", "x"], expect: "positive integer" },
      { args: ["--free-rpm", "0"], expect: "positive integer" },
      { args: ["--max-retries", "0"], expect: "positive integer" },
      { args: ["--prompt", "bogus"], expect: "--prompt" },
      { args: ["--unknown"], expect: "unknown flag" },
      { args: ["--limit"], expect: "missing value" },
      { args: ["--reaudit"], expect: "missing value" },
      { args: ["--reaudit="], expect: "requires a report path" },
      { args: ["--live", "--reaudit", fixture], expect: "cannot be combined with --live" },
      { args: ["--mock", "--cases", "no_such_case", "--out", outDir], expect: "unknown case id" },
      { args: ["--mock", "--filter", "no-such-model", "--out", outDir], expect: "no models selected" },
    ];
    for (const item of cases) {
      const stdout = linesSink();
      const stderr = linesSink();
      const outcome = await runCli(item.args, {
        cwd: PACKAGE_DIR,
        env: {},
        stdout: stdout.write,
        stderr: stderr.write,
        fetchImpl: undefined,
        now: () => FIXED_NOW,
      });
      assert.equal(outcome.exitCode, 2, `args: ${item.args.join(" ")}`);
      assert.ok(
        stderr.lines.join("\n").includes(item.expect),
        `expected "${item.expect}" in stderr for ${item.args.join(" ")}`,
      );
    }

    const helpStdout = linesSink();
    const helpStderr = linesSink();
    const help = await runCli(["--help"], {
      cwd: PACKAGE_DIR,
      env: {},
      stdout: helpStdout.write,
      stderr: helpStderr.write,
      fetchImpl: undefined,
      now: () => FIXED_NOW,
    });
    assert.equal(help.exitCode, 0);
    const helpText = helpStdout.lines.join("\n");
    assert.ok(helpText.includes("Usage: node src/cli.ts"));
    assert.ok(helpText.includes("--reaudit <report.json>"));
    assert.ok(helpText.includes("--prompt <framed|raw|core>"));
    assert.ok(helpText.includes("--system <text>"));
    assert.deepEqual(helpStderr.lines, []);
    assert.deepEqual(help.files, []);
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});
