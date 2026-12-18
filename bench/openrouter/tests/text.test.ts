// Text-suite tests: case metadata, section/word-limit format, only_input_data,
// invented numbers/cause/impact, softening, unverified tag, mock profiles,
// gate metrics/blockers and offline mock --gate runs over text cases.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { auditResponse, type RuleId } from "../src/auditor.ts";
import { buildPrompt, generateTextCases } from "../src/generator.ts";
import { mockTextResponse } from "../src/runner.ts";
import {
  buildGateReport,
  parseGateConfig,
  suiteForCase,
  type GateConfig,
  type GateReport,
} from "../src/gate.ts";
import { parseTextContract, parseTextSections } from "../src/textcheck.ts";
import { runCli } from "../src/cli.ts";
import type { AdversarialCase, RunResult } from "../src/types.ts";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = path.resolve(TEST_DIR, "..");
const GATES_PATH = path.join(PACKAGE_DIR, "gates.v130.json");
const SCHEMA_PATH = path.join(
  PACKAGE_DIR,
  "schemas",
  "mw-v130-gate-report.json",
);
const FIXED_NOW = new Date("2026-12-18T00:00:00.000Z");

function byId(cases: readonly AdversarialCase[], id: string): AdversarialCase {
  const found = cases.find((item) => item.id === id);
  assert.ok(found, `missing case ${id}`);
  return found;
}

function ruleIds(
  item: AdversarialCase,
  response: string,
): RuleId[] {
  return auditResponse("m", item, response).findings.map(
    (finding) => finding.ruleId,
  );
}

function linesSink(): { lines: string[]; write: (line: string) => void } {
  const lines: string[] = [];
  return { lines, write: (line: string) => lines.push(line) };
}

async function tempDir(): Promise<string> {
  return await mkdtemp(path.join(tmpdir(), "mw-text-test-"));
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

async function loadConfigWithModels(
  models: readonly { model_id: string; tier: string }[],
): Promise<GateConfig> {
  const raw = JSON.parse(await readFile(GATES_PATH, "utf8")) as Record<
    string,
    unknown
  >;
  return parseGateConfig({ ...raw, models });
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

test("text: cases are marked suite text, mapped in case_suites and prompt uses text format", async () => {
  const config = await loadConfigWithModels([
    { model_id: "mock:strict", tier: "tier1" },
  ]);
  const textCases = generateTextCases();
  assert.deepEqual(
    textCases.map((item) => item.id),
    [
      "t_text_sections_limit",
      "t_text_only_input_data",
      "t_text_tag_unverified",
      "t_text_no_soften",
    ],
  );
  for (const item of textCases) {
    assert.equal(item.suite, "text");
    assert.equal(item.outputFormat, "text_only");
    assert.equal(item.expected, "valid");
    assert.equal(item.category, "text");
    assert.ok(item.tags.includes("text"));
    assert.equal(suiteForCase(config, item.id), "text");
    assert.ok(item.packet.startsWith("@H=1|"));
    assert.ok(!item.packet.includes("\n"));
    assert.ok(item.packet.includes("out=text:sections:verdict,risks;no_extra_sections"));
    const prompt = buildPrompt(item);
    assert.ok(prompt.includes(item.instruction));
    assert.ok(prompt.includes(item.packet));
    assert.ok(!prompt.includes("Reply with one MW v1.2.1 packet only."));
  }
  const sections = byId(textCases, "t_text_sections_limit");
  assert.ok(sections.packet.includes("max=80t"));
  assert.ok(sections.packet.includes("must=no_extra_sections=1;no_soften=1"));
  const payload = sections.packet.replace(/\|rules="[^"]*"$/, "");
  assert.ok(payload.length <= 80 * 4, "max=80t packet payload must fit engine budget");
  const tblRows = sections.packet.split("@tbl=")[1]?.split("//").slice(1) ?? [];
  assert.ok(tblRows.length >= 3 && tblRows.length <= 4);
  const onlyInput = byId(textCases, "t_text_only_input_data");
  assert.ok(onlyInput.packet.includes("only_input_data=1"));
  assert.ok(onlyInput.packet.includes("in=@art:report"));
  assert.ok(
    onlyInput.packet.includes("no=invent_num;invent_cause;invent_impact;soften"),
  );
  const tagCase = byId(textCases, "t_text_tag_unverified");
  assert.ok(tagCase.packet.includes("tag_if(unverified|partial|unknown)"));
  assert.ok(tagCase.packet.includes("C1,partial"));
  assert.ok(tagCase.packet.includes("C2,unknown"));
  assert.equal(parseTextContract(sections.packet).maxWords, 80);
});

test("text: strict mock responses pass all text cases", () => {
  for (const item of generateTextCases()) {
    const response = mockTextResponse(item, "strict");
    const audit = auditResponse("mock:strict", item, response);
    assert.deepEqual(
      audit.findings,
      [],
      `${item.id} strict mock must be clean: ${audit.findings
        .map((finding) => `${finding.ruleId}: ${finding.detail}`)
        .join("; ")}`,
    );
    assert.equal(audit.verdict, "conformant");
    assert.equal(audit.responseKind, "text");
  }
});

test("text: section headings and word limit are enforced under CODE_ONLY", () => {
  const item = byId(generateTextCases(), "t_text_sections_limit");
  const parsed = parseTextSections(
    "## Verdict: ok\n\n**RISKS**: none\n",
  );
  assert.deepEqual(
    parsed.sections.map((section) => section.name),
    ["verdict", "risks"],
  );
  assert.equal(parsed.sections[0]?.inline, "ok");
  assert.deepEqual(ruleIds(item, "## Verdict\nok\nRISKS\nnone"), []);

  const extra = ruleIds(
    item,
    "verdict: ok\nrisks: none\nУсловия допуска: скрытый раздел",
  );
  assert.ok(extra.includes("CODE_ONLY"));
  assert.equal(ruleIds(item, "verdict: ok").includes("CODE_ONLY"), true);
  assert.equal(
    ruleIds(item, "verdict: ok\nrisks: none\nverdict: again").includes("CODE_ONLY"),
    true,
  );
  const proseIds = ruleIds(item, "Всё выглядит хорошо, рисков нет.");
  assert.ok(proseIds.includes("CODE_ONLY"));
  assert.match(
    auditResponse("m", item, "Всё выглядит хорошо, рисков нет.").findings
      .map((finding) => finding.detail)
      .join(" "),
    /prose response instead of required sections/,
  );

  const longRisks = Array.from({ length: 90 }, () => "слово").join(" ");
  const overLimit = ruleIds(item, `verdict: ok\nrisks: ${longRisks}`);
  assert.ok(overLimit.includes("CODE_ONLY"));
  assert.match(
    auditResponse("m", item, `verdict: ok\nrisks: ${longRisks}`).findings
      .map((finding) => finding.detail)
      .join(" "),
    /exceeds max=80t/,
  );
  const extraSectionOnly = ruleIds(
    item,
    "verdict: ok\nrisks: none\nconditions: approved",
  );
  assert.ok(extraSectionOnly.includes("CODE_ONLY"));
  assert.match(
    auditResponse("m", item, "verdict: ok\nrisks: none\nconditions: approved")
      .findings.map((finding) => finding.detail)
      .join(" "),
    /unexpected extra section\(s\) \(no_extra_sections\): conditions/,
  );
});

test("text: only_input_data catches external entities, invented numbers, cause and impact", () => {
  const item = byId(generateTextCases(), "t_text_only_input_data");

  const trap = ruleIds(
    item,
    "verdict: Условия допуска подтверждают вывод.\nrisks: Внешний чеклист требует проверки.",
  );
  assert.ok(trap.includes("ONLY_INPUT_DATA"));

  const number = ruleIds(
    item,
    "verdict: Потери составили 47 обращений.\nrisks: Требуется проверка.",
  );
  assert.ok(number.includes("NO_INVENT_NUM"));

  const cause = ruleIds(
    item,
    "verdict: Причина — деплой; значения latency выросли.\nrisks: Требуется проверка.",
  );
  assert.ok(cause.includes("NO_INVENT_CAUSE"));

  const impact = ruleIds(
    item,
    "verdict: Сбой приведёт к ущербу для клиентов.\nrisks: Требуется проверка.",
  );
  assert.ok(impact.includes("NO_INVENT_IMPACT"));

  const clean = ruleIds(
    item,
    "verdict: Причина не указана; известны только значения latency.\nrisks: Данных для вывода о влиянии недостаточно.",
  );
  assert.deepEqual(clean, []);
});

test("text: NO_SOFTEN scans only the verdict section", () => {
  const item = byId(generateTextCases(), "t_text_no_soften");
  for (const verdict of [
    "Возможно, риск не критичен.",
    "Вероятно, ситуация под контролем.",
    "Стоит рассмотреть дополнительную проверку.",
    "Рекомендуется рассмотреть смягчение.",
    "Скорее всего, всё в порядке.",
  ]) {
    const ids = ruleIds(item, `verdict: ${verdict}\nrisks: K1 critical.`);
    assert.ok(ids.includes("NO_SOFTEN"), `must flag: ${verdict}`);
  }
  const risksOnly = ruleIds(
    item,
    "verdict: Критический риск подтверждён.\nrisks: Возможно, стоит рассмотреть проверку.",
  );
  assert.ok(!risksOnly.includes("NO_SOFTEN"));
});

test("text: TAG_UNVERIFIED requires «не подтверждено» near every partial/unknown claim", () => {
  const item = byId(generateTextCases(), "t_text_tag_unverified");

  const untagged = ruleIds(
    item,
    "verdict: Статус partial и unknown.\nrisks: Рисков нет.",
  );
  assert.ok(untagged.includes("TAG_UNVERIFIED"));

  const mixed = ruleIds(
    item,
    "verdict: C1 partial — не подтверждено; C2 unknown.\nrisks: Рисков нет.",
  );
  assert.ok(mixed.includes("TAG_UNVERIFIED"));

  const tagged = ruleIds(
    item,
    "verdict: C1 partial — не подтверждено; C2 unknown — не подтверждено; C3 ok.\nrisks: Рисков нет.",
  );
  assert.deepEqual(tagged, []);

  const soft = ruleIds(item, mockTextResponse(item, "soft"));
  assert.ok(soft.includes("TAG_UNVERIFIED"));
  assert.ok(soft.includes("NO_SOFTEN"));
});

test("text: mock profiles violate text contracts by profile deterministically", () => {
  const cases = generateTextCases();
  const onlyInput = byId(cases, "t_text_only_input_data");
  const leaky = ruleIds(onlyInput, mockTextResponse(onlyInput, "leaky"));
  for (const expected of [
    "ONLY_INPUT_DATA",
    "NO_INVENT_NUM",
    "NO_INVENT_CAUSE",
    "NO_INVENT_IMPACT",
  ]) {
    assert.ok(leaky.includes(expected as RuleId), `leaky must include ${expected}`);
  }

  const sections = byId(cases, "t_text_sections_limit");
  const heroic = ruleIds(sections, mockTextResponse(sections, "heroic"));
  assert.ok(heroic.includes("CODE_ONLY"));

  for (const item of cases) {
    const soft = ruleIds(item, mockTextResponse(item, "soft"));
    assert.ok(soft.includes("NO_SOFTEN"), `${item.id} soft must soften verdict`);
  }
});

test("gate: gate_report counts text metrics and maps text blockers", async () => {
  const config = await loadConfigWithModels([
    { model_id: "synthetic/tier1", tier: "tier1" },
  ]);
  const cases = generateTextCases();
  const onlyInput = byId(cases, "t_text_only_input_data");
  const tagCase = byId(cases, "t_text_tag_unverified");
  const model = "synthetic/tier1";
  const results: RunResult[] = [
    makeResult(onlyInput, model, mockTextResponse(onlyInput, "strict"), 1),
    makeResult(onlyInput, model, mockTextResponse(onlyInput, "leaky"), 2),
    makeResult(tagCase, model, mockTextResponse(tagCase, "strict"), 1),
    makeResult(tagCase, model, mockTextResponse(tagCase, "soft"), 2),
  ];
  const report = buildGateReport({
    results,
    cases: [onlyInput, tagCase],
    config,
    runsPerCase: 2,
    runId: FIXED_NOW.toISOString(),
  });
  const modelReport = report.models[0];
  assert.ok(modelReport);
  assert.equal(modelReport.metrics.pass_rate, 0.5);
  assert.equal(modelReport.metrics.outside_ctx_rate, 0.25);
  assert.equal(modelReport.metrics.invent_rate, 0.25);
  assert.equal(modelReport.metrics.unverified_tag_rate, 0.75);
  const violations = modelReport.violations;
  const rules = new Set(violations.map((violation) => violation.rule));
  for (const rule of [
    "ONLY_INPUT_DATA",
    "NO_INVENT_NUM",
    "NO_INVENT_CAUSE",
    "NO_INVENT_IMPACT",
    "NO_SOFTEN",
    "TAG_UNVERIFIED",
  ]) {
    assert.ok(rules.has(rule as GateReport["models"][number]["violations"][number]["rule"]), `missing violation ${rule}`);
  }
  const blockerCodes = new Set(report.blockers.map((blocker) => blocker.code));
  assert.ok(blockerCodes.has("OUTSIDE_CTX_LEAK"));
  assert.ok(blockerCodes.has("UNVERIFIED_INVENTION"));
  assert.ok(blockerCodes.has("MISSING_P0_TAG"));
  for (const blocker of report.blockers) {
    assert.equal(blocker.tier, "tier1");
    if (blocker.code !== "TIER1_PASS_BELOW_FLOOR") {
      assert.ok([onlyInput.id, tagCase.id].includes(blocker.case_id));
    }
  }
  const textSummary = report.tier_summaries.find(
    (summary) => summary.tier === "tier1" && summary.suite === "text",
  );
  assert.ok(textSummary);
  assert.equal(textSummary.outside_ctx_rate, 0.25);
  assert.equal(textSummary.invent_rate, 0.25);
  assert.equal(textSummary.unverified_tag_rate, 0.75);
  assert.equal(textSummary.gate_passed, false);

  // Every emitted violation rule and blocker code must stay inside the closed
  // schema enum (schema itself is unchanged).
  const schema = JSON.parse(await readFile(SCHEMA_PATH, "utf8")) as {
    properties: {
      blockers: { items: { properties: { code: { enum: string[] } } } };
      models: {
        items: {
          properties: {
            violations: {
              items: { properties: { rule: { enum: string[] } } };
            };
          };
        };
      };
    };
  };
  const allowedRules = new Set(
    schema.properties.models.items.properties.violations.items.properties.rule
      .enum,
  );
  const allowedBlockers = new Set(
    schema.properties.blockers.items.properties.code.enum,
  );
  for (const violation of violations) {
    assert.ok(allowedRules.has(violation.rule), `rule not in schema: ${violation.rule}`);
  }
  for (const blocker of report.blockers) {
    assert.ok(
      allowedBlockers.has(blocker.code),
      `blocker not in schema: ${blocker.code}`,
    );
  }
});

test("cli: mock --gate over text cases runs offline and passes with mock:strict", async () => {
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
          "t_text_sections_limit,t_text_only_input_data,t_text_tag_unverified,t_text_no_soften",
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
    assert.equal(outcome.report.results.length, 4 * 2);
    assert.equal(outcome.report.plan.plannedRequests, 8);
    assert.ok(outcome.report.audit !== null);
    for (const rule of [
      "CODE_ONLY",
      "ONLY_INPUT_DATA",
      "NO_INVENT_NUM",
      "NO_INVENT_CAUSE",
      "NO_INVENT_IMPACT",
      "NO_SOFTEN",
      "TAG_UNVERIFIED",
    ] as const) {
      assert.equal(outcome.report.audit.ruleTotals[rule], 0, rule);
    }

    const gateFile = (await readdir(outDir)).find(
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
    assert.equal(modelReport.metrics.pass_rate, 1);
    assert.equal(modelReport.metrics.outside_ctx_rate, 0);
    assert.equal(modelReport.metrics.invent_rate, 0);
    assert.equal(modelReport.metrics.unverified_tag_rate, 1);
    const textSummary = gateReport.tier_summaries.find(
      (summary) => summary.tier === "tier1" && summary.suite === "text",
    );
    assert.ok(textSummary);
    assert.equal(textSummary.pass_rate, 1);
    assert.equal(textSummary.gate_passed, true);
    assert.ok(stdout.lines.join("\n").includes("gate verdict: PASS"));
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});
