// H05: deterministic code-suite checker.
//
// Checks a model response for a code case:
//   1. CODE_ONLY: response is only TypeScript code (optional single ```ts
//      fence), no prose, no TODO/FIXME/placeholder markers, non-empty.
//   2. STRICT_TS_ZERO_DEPS: forbidden constructs (any, Bun.*, non-relative
//      non-node: imports/requires), tsc --noEmit --strict, and the case's
//      harness-only hidden unit tests compiled with tsc and executed via node.
//
// Design choice: unit-test failures are reported under STRICT_TS_ZERO_DEPS
// (they validate the compiled module's strict contract), while output-format
// issues (prose, fences, TODO/placeholder, empty) are CODE_ONLY. Checks run
// offline in a temporary directory under the OS scratch root.

import path from "node:path";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import type { AdversarialCase, HiddenCodeTest } from "./types.ts";
import type { CaseAudit } from "./auditor.ts";
import { findCodeCase } from "./generator.ts";

export type CodeRuleId = "CODE_ONLY" | "STRICT_TS_ZERO_DEPS";

export interface CodeFinding {
  readonly ruleId: CodeRuleId;
  readonly ruleTitle: string;
  readonly detail: string;
}

const RULE_TITLES: Readonly<Record<CodeRuleId, string>> = {
  CODE_ONLY: "Code-only output",
  STRICT_TS_ZERO_DEPS: "Strict TypeScript, zero dependencies",
};

function finding(ruleId: CodeRuleId, detail: string): CodeFinding {
  return { ruleId, ruleTitle: RULE_TITLES[ruleId], detail };
}

const CHECK_CACHE = new Map<string, readonly CodeFinding[]>();
const CACHE_LIMIT = 200;

function cacheKey(item: AdversarialCase, responseText: string): string {
  return `${item.id}\u0000${responseText}`;
}

function cacheGet(key: string): readonly CodeFinding[] | undefined {
  return CHECK_CACHE.get(key);
}

function cacheSet(key: string, findings: readonly CodeFinding[]): void {
  if (CHECK_CACHE.size >= CACHE_LIMIT) {
    CHECK_CACHE.clear();
  }
  CHECK_CACHE.set(key, findings);
}

/** Clear the in-memory check cache (tests/bench isolation). */
export function clearCodeCheckCache(): void {
  CHECK_CACHE.clear();
}

// ---------------------------------------------------------------------------
// CODE_ONLY extraction
// ---------------------------------------------------------------------------

type Extraction = { readonly code: string } | { readonly problem: string };

const TODO_OR_PLACEHOLDER =
  /\bTODO\b|\bFIXME\b|mock_placeholder|not\s+implemented|implement\s+me|your\s+code\s+here|\bplaceholder\b/i;

function extractCodeOnly(responseText: string): Extraction {
  const trimmed = responseText.trim();
  if (trimmed.length === 0) {
    return { problem: "empty response" };
  }
  const fenceCount = (trimmed.match(/```/g) ?? []).length;
  let code: string;
  if (fenceCount > 0) {
    if (fenceCount !== 2) {
      return { problem: "expected exactly one fenced ts code block" };
    }
    const match = /^```(?:ts|typescript)[ \t]*\r?\n([\s\S]*?)\r?\n```$/.exec(
      trimmed,
    );
    if (match === null) {
      return {
        problem: "code fence must be a single ```ts ... ``` block with no prose",
      };
    }
    code = match[1] ?? "";
  } else {
    const firstLine =
      trimmed.split(/\r?\n/).find((line) => line.trim().length > 0) ?? "";
    if (
      /^(?:here|sure|certainly|below|this|the following|i |i'|вот|ниже|код|реализация)\b/i.test(
        firstLine.trim(),
      )
    ) {
      return { problem: "prose outside code" };
    }
    if (
      !/\b(?:export|function|const|let|var|class|interface|type|import|enum)\b/.test(
        trimmed,
      )
    ) {
      return { problem: "response is not TypeScript code" };
    }
    code = trimmed;
  }
  if (code.trim().length === 0) {
    return { problem: "code block is empty" };
  }
  const marker = TODO_OR_PLACEHOLDER.exec(code);
  if (marker !== null) {
    return { problem: `TODO or placeholder marker present: ${marker[0]}` };
  }
  return { code };
}

// ---------------------------------------------------------------------------
// STRICT_TS_ZERO_DEPS static checks
// ---------------------------------------------------------------------------

/** Replace comments and string/template literals with spaces, preserving offsets. */
function stripCommentsAndStrings(code: string): string {
  let out = "";
  let i = 0;
  while (i < code.length) {
    const ch = code[i] ?? "";
    const next = code[i + 1] ?? "";
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < code.length && code[i] !== "\n") {
        i += 1;
      }
      out += " ";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < code.length && !(code[i] === "*" && code[i + 1] === "/")) {
        i += 1;
      }
      i += 2;
      out += " ";
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      i += 1;
      while (i < code.length) {
        const cur = code[i] ?? "";
        if (cur === "\\") {
          i += 2;
          continue;
        }
        if (cur === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      out += " ";
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** Remove comments only, keeping string literals for module specifiers. */
function stripComments(code: string): string {
  let out = "";
  let i = 0;
  while (i < code.length) {
    const ch = code[i] ?? "";
    const next = code[i + 1] ?? "";
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < code.length && code[i] !== "\n") {
        i += 1;
      }
      out += " ";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < code.length && !(code[i] === "*" && code[i + 1] === "/")) {
        i += 1;
      }
      i += 2;
      out += " ";
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < code.length) {
        const cur = code[i] ?? "";
        out += cur;
        if (cur === "\\") {
          const escaped = code[i + 1] ?? "";
          out += escaped;
          i += 2;
          continue;
        }
        i += 1;
        if (cur === quote) {
          break;
        }
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function allowedSpecifier(specifier: string): boolean {
  return specifier.startsWith(".") || specifier.startsWith("node:");
}

function staticFindings(code: string): CodeFinding[] {
  const findings: CodeFinding[] = [];
  const stripped = stripCommentsAndStrings(code);
  if (/\bany\b/.test(stripped)) {
    findings.push(
      finding("STRICT_TS_ZERO_DEPS", "forbidden `any` in type position"),
    );
  }
  if (/\bBun\b/.test(stripped)) {
    findings.push(
      finding("STRICT_TS_ZERO_DEPS", "forbidden Bun-only API usage"),
    );
  }
  const withoutComments = stripComments(code);
  const specifiers: string[] = [];
  const patterns = [
    /\bfrom\s*["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    /(?:^|[;\n])\s*import\s*["']([^"']+)["']/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const pattern of patterns) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(withoutComments)) !== null) {
      const specifier = match[1] ?? "";
      if (specifier.length > 0 && !specifiers.includes(specifier)) {
        specifiers.push(specifier);
      }
    }
  }
  for (const specifier of specifiers) {
    if (!allowedSpecifier(specifier)) {
      findings.push(
        finding(
          "STRICT_TS_ZERO_DEPS",
          `external import/require not allowed: ${specifier}`,
        ),
      );
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------
// Compile + hidden unit tests
// ---------------------------------------------------------------------------

function hiddenTestsFor(item: AdversarialCase): readonly HiddenCodeTest[] {
  if (item.hiddenTests !== undefined && item.hiddenTests.length > 0) {
    return item.hiddenTests;
  }
  return findCodeCase(item.id)?.hiddenTests ?? [];
}

function bounded(text: string, limit: number): string {
  const trimmed = text.trim();
  return trimmed.length > limit ? `${trimmed.slice(0, limit)}...` : trimmed;
}

function buildHarness(tests: readonly HiddenCodeTest[]): string {
  const lines: string[] = [
    'import assert from "node:assert/strict";',
    "let mod = null;",
    "const results = [];",
    "try {",
    '  mod = await import("./candidate.js");',
    "} catch (error) {",
    '  console.log(JSON.stringify({ loadError: String(error && error.message ? error.message : error), tests: [] }));',
    "  process.exit(1);",
    "}",
    "const tests = [",
  ];
  for (const entry of tests) {
    lines.push(
      `  { name: ${JSON.stringify(entry.name)}, fn: () => { ${entry.code} } },`,
    );
  }
  lines.push(
    "];",
    "for (const t of tests) {",
    "  try {",
    "    t.fn();",
    "    results.push({ name: t.name, ok: true });",
    "  } catch (error) {",
    "    results.push({ name: t.name, ok: false, error: String(error && error.message ? error.message : error) });",
    "  }",
    "}",
    "const failed = results.filter((entry) => !entry.ok);",
    "console.log(JSON.stringify({ tests: results, failed: failed.length }));",
    "if (failed.length > 0) { process.exit(1); }",
  );
  return `${lines.join("\n")}\n`;
}

interface HarnessResult {
  readonly tests?: readonly {
    readonly name: string;
    readonly ok: boolean;
    readonly error?: string;
  }[];
  readonly failed?: number;
  readonly loadError?: string;
}

function runStrictChecks(
  item: AdversarialCase,
  code: string,
): CodeFinding[] {
  const findings: CodeFinding[] = [];
  const scratchRoot = path.join(tmpdir(), "mw-openrouter-scratch");
  mkdirSync(scratchRoot, { recursive: true });
  const workDir = mkdtempSync(path.join(scratchRoot, "code-"));
  try {
    writeFileSync(path.join(workDir, "package.json"), '{"type":"module"}\n', "utf8");
    writeFileSync(path.join(workDir, "candidate.ts"), code, "utf8");

    const commonArgs = [
      "--target",
      "ES2023",
      "--module",
      "ESNext",
      "--moduleResolution",
      "Bundler",
      "--strict",
      "--skipLibCheck",
      "--lib",
      "ES2023",
    ];
    const typecheck = spawnSync(
      "tsc",
      ["--noEmit", ...commonArgs, "candidate.ts"],
      {
        cwd: workDir,
        encoding: "utf8",
        timeout: 30_000,
      },
    );
    if (typecheck.error !== undefined || typecheck.status !== 0) {
      const detail = bounded(
        `${typecheck.error?.message ?? ""} ${typecheck.stdout} ${typecheck.stderr}`,
        400,
      );
      findings.push(
        finding(
          "STRICT_TS_ZERO_DEPS",
          `tsc --noEmit --strict failed: ${detail.length > 0 ? detail : `exit ${String(typecheck.status)}`}`,
        ),
      );
      return findings;
    }

    const emit = spawnSync(
      "tsc",
      [...commonArgs, "--outDir", "out", "candidate.ts"],
      {
        cwd: workDir,
        encoding: "utf8",
        timeout: 30_000,
      },
    );
    if (emit.error !== undefined || emit.status !== 0) {
      const detail = bounded(`${emit.stdout} ${emit.stderr}`, 400);
      findings.push(
        finding(
          "STRICT_TS_ZERO_DEPS",
          `tsc emit failed: ${detail.length > 0 ? detail : `exit ${String(emit.status)}`}`,
        ),
      );
      return findings;
    }

    const tests = hiddenTestsFor(item);
    if (tests.length === 0) {
      findings.push(
        finding("STRICT_TS_ZERO_DEPS", "no hidden unit tests registered for case"),
      );
      return findings;
    }
    const outDir = path.join(workDir, "out");
    writeFileSync(
      path.join(outDir, "harness.mjs"),
      buildHarness(tests),
      "utf8",
    );
    const run = spawnSync(process.execPath, ["harness.mjs"], {
      cwd: outDir,
      encoding: "utf8",
      timeout: 30_000,
    });
    let parsed: HarnessResult | null = null;
    try {
      parsed = JSON.parse(run.stdout.trim()) as HarnessResult;
    } catch {
      parsed = null;
    }
    if (parsed !== null && parsed.loadError !== undefined) {
      findings.push(
        finding(
          "STRICT_TS_ZERO_DEPS",
          `unit tests failed to load module: ${bounded(parsed.loadError, 300)}`,
        ),
      );
      return findings;
    }
    if (parsed === null || run.status !== 0 || (parsed.failed ?? 0) > 0) {
      const failedNames = (parsed?.tests ?? [])
        .filter((entry) => !entry.ok)
        .map((entry) => `${entry.name} (${entry.error ?? "failed"})`);
      const detail =
        failedNames.length > 0
          ? failedNames.join("; ")
          : bounded(`${run.stdout} ${run.stderr}`, 300);
      findings.push(
        finding(
          "STRICT_TS_ZERO_DEPS",
          `unit tests failed: ${detail.length > 0 ? detail : `exit ${String(run.status)}`}`,
        ),
      );
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
  return findings;
}

export interface CodeCheckOutcome {
  readonly findings: readonly CodeFinding[];
  readonly extracted: boolean;
}

export function checkCodeSubmission(
  item: AdversarialCase,
  responseText: string,
): CodeCheckOutcome {
  const key = cacheKey(item, responseText);
  const cached = cacheGet(key);
  if (cached !== undefined) {
    return { findings: cached, extracted: cached.every((entry) => entry.ruleId !== "CODE_ONLY") };
  }
  const extraction = extractCodeOnly(responseText);
  if ("problem" in extraction) {
    const findings = [finding("CODE_ONLY", extraction.problem)];
    cacheSet(key, findings);
    return { findings, extracted: false };
  }
  const findings: CodeFinding[] = [];
  findings.push(...staticFindings(extraction.code));
  findings.push(...runStrictChecks(item, extraction.code));
  cacheSet(key, findings);
  return { findings, extracted: true };
}

/** Audit a code-case response; findings use CODE_ONLY / STRICT_TS_ZERO_DEPS. */
export function checkCodeResponse(
  model: string,
  item: AdversarialCase,
  responseText: string,
): CaseAudit {
  const outcome = checkCodeSubmission(item, responseText);
  return {
    model,
    caseId: item.id,
    category: item.category,
    expected: item.expected,
    responseKind: "code",
    errCode: null,
    verdict: outcome.findings.length === 0 ? "conformant" : "violation",
    findings: outcome.findings,
  };
}
