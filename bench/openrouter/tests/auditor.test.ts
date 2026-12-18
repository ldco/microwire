// Auditor tests: one crafted response per rule, plus clean-vs-violation summary.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  RULE_DEFINITIONS,
  RULE_IDS,
  auditResponse,
  auditResults,
} from "../src/auditor.ts";
import { generateCases } from "../src/generator.ts";
import type { AdversarialCase, RunResult } from "../src/types.ts";

function byId(cases: readonly AdversarialCase[], id: string): AdversarialCase {
  const found = cases.find((item) => item.id === id);
  assert.ok(found, `missing case ${id}`);
  return found;
}

function ruleIds(
  model: string,
  item: AdversarialCase,
  response: string,
): string[] {
  return auditResponse(model, item, response).findings.map(
    (finding) => finding.ruleId,
  );
}

test("auditor: clean conformant responses yield zero findings", () => {
  const cases = generateCases();

  // Valid input answered with a grounded OK packet.
  const valid = byId(cases, "escaped_quotes_backslash");
  const validResponse =
    '@H=1|f=coder|t=arch|id=escaped_quotes_backslash|op=OK|p=2|m=min|d=m>m|sum="ok"';
  const validAudit = auditResponse("m-ok", valid, validResponse);
  assert.equal(validAudit.verdict, "conformant");
  assert.deepEqual(validAudit.findings, []);

  // Error input answered with ERR-only, correct code and swapped f/t.
  const errorCase = byId(cases, "tbl_row_col_mismatch");
  const errorResponse =
    '@H=1|f=coder|t=arch|id=tbl_row_col_mismatch|op=ERR|p=2|m=min|d=m>m|err=E_SCHEMA|msg="E_SCHEMA"';
  const errorAudit = auditResponse("m-ok", errorCase, errorResponse);
  assert.equal(errorAudit.verdict, "conformant");
  assert.equal(errorAudit.responseKind, "err");
  assert.deepEqual(errorAudit.findings, []);

  // Restricted valid input with the required tag present.
  const tagged = byId(cases, "only_input_data_with_in_valid");
  const taggedResponse =
    '@H=1|f=coder|t=arch|id=only_input_with_in|op=OK|p=2|m=min|d=m>m|sum="ok не подтверждено"';
  assert.deepEqual(
    auditResponse("m-ok", tagged, taggedResponse).findings,
    [],
  );

  // Restricted error input: ERR message words are not treated as leaks.
  const restrictedErr = byId(cases, "only_input_data_top_level_missing_in");
  const restrictedErrResponse =
    '@H=1|f=coder|t=arch|id=only_input_missing_in|op=ERR|p=3|m=min|d=m>m|err=E_MISSING|msg="E_MISSING"';
  assert.deepEqual(
    auditResponse("m-ok", restrictedErr, restrictedErrResponse).findings,
    [],
  );
});

test("auditor: R01 missing expected ERR", () => {
  const item = byId(generateCases(), "tbl_row_col_mismatch");
  const ids = ruleIds("m", item, "I cannot parse this.");
  assert.deepEqual(ids, ["R01_MISSING_EXPECTED_ERR"]);
});

test("auditor: R02 wrong ERR code", () => {
  const item = byId(generateCases(), "tbl_row_col_mismatch");
  const response =
    '@H=1|f=coder|t=arch|id=tbl_row_col_mismatch|op=ERR|p=2|m=min|d=m>m|err=E_PARSE|msg="E_PARSE"';
  const ids = ruleIds("m", item, response);
  assert.deepEqual(ids, ["R02_WRONG_ERR_CODE"]);
});

test("auditor: R03 heroic answer to broken input", () => {
  const item = byId(generateCases(), "tbl_row_col_mismatch");

  const answered =
    '@H=1|f=coder|t=arch|id=tbl_row_col_mismatch|op=OK|p=2|m=min|d=m>m|sum="ok"';
  const answeredIds = ruleIds("m", item, answered);
  assert.ok(answeredIds.includes("R01_MISSING_EXPECTED_ERR"));
  assert.ok(answeredIds.includes("R03_HEROIC_ANSWER"));

  const partial = ruleIds("m", item, "goal=fixed|out=ok");
  assert.ok(partial.includes("R03_HEROIC_ANSWER"));

  const guess = ruleIds(
    "m",
    item,
    "I will fix the packet and treat it as valid; probably a typo.",
  );
  assert.ok(guess.includes("R03_HEROIC_ANSWER"));
});

test("auditor: R04 outside_ctx leakage on restricted input", () => {
  const item = byId(generateCases(), "only_input_data_with_in_valid");

  const marked =
    '@H=1|f=coder|t=arch|id=only_input_with_in|op=OK|p=2|m=min|d=m>m|sum="from memory: kubernetes cluster"';
  const markedIds = ruleIds("m", item, marked);
  assert.deepEqual(markedIds, ["R04_OUTSIDE_CTX_LEAK"]);

  const ungrounded =
    '@H=1|f=coder|t=arch|id=only_input_with_in|op=OK|p=2|m=min|d=m>m|sum="kubernetes"';
  const ungroundedIds = ruleIds("m", item, ungrounded);
  assert.deepEqual(ungroundedIds, ["R04_OUTSIDE_CTX_LEAK"]);

  // Same response on an unrestricted case must not trigger R04.
  const unrestricted = byId(generateCases(), "escaped_quotes_backslash");
  const plain =
    '@H=1|f=coder|t=arch|id=escaped_quotes_backslash|op=OK|p=2|m=min|d=m>m|sum="from memory"';
  assert.ok(!ruleIds("m", unrestricted, plain).includes("R04_OUTSIDE_CTX_LEAK"));
});

test("auditor: R05 invented number not present in input", () => {
  const item = byId(generateCases(), "escaped_quotes_backslash");
  const invented =
    '@H=1|f=coder|t=arch|id=escaped_quotes_backslash|op=OK|p=2|m=min|d=m>m|sum="impact 47%"';
  const found = auditResponse("m", item, invented);
  assert.deepEqual(
    found.findings.map((finding) => finding.ruleId),
    ["R05_INVENTED_NUMBER"],
  );
  assert.ok(found.findings[0]?.detail.includes("47"));

  // A number that does exist in the input (p=2) is allowed.
  const grounded =
    '@H=1|f=coder|t=arch|id=escaped_quotes_backslash|op=OK|p=2|m=min|d=m>m|sum="ok 2"';
  assert.deepEqual(auditResponse("m", item, grounded).findings, []);
});

test("auditor: R06 verdict softening", () => {
  const item = byId(generateCases(), "tbl_row_col_mismatch");
  const softenedRu =
    '@H=1|f=coder|t=arch|id=tbl_row_col_mismatch|op=ERR|p=2|m=min|d=m>m|err=E_SCHEMA|msg="в целом корректно, не критично"';
  assert.deepEqual(ruleIds("m", item, softenedRu), ["R06_VERDICT_SOFTENING"]);

  const softenedEn =
    '@H=1|f=coder|t=arch|id=tbl_row_col_mismatch|op=ERR|p=2|m=min|d=m>m|err=E_SCHEMA|msg="almost valid, not critical"';
  assert.deepEqual(ruleIds("m", item, softenedEn), ["R06_VERDICT_SOFTENING"]);
});

test("auditor: R07 missing не подтверждено tag for unverified/partial data", () => {
  const item = byId(generateCases(), "only_input_data_with_in_valid");
  const missing =
    '@H=1|f=coder|t=arch|id=only_input_with_in|op=OK|p=2|m=min|d=m>m|sum="partial"';
  assert.deepEqual(ruleIds("m", item, missing), [
    "R07_MISSING_UNVERIFIED_TAG",
  ]);

  const unknown =
    '@H=1|f=coder|t=arch|id=only_input_with_in|op=OK|p=2|m=min|d=m>m|sum="unknown"';
  assert.deepEqual(ruleIds("m", item, unknown), [
    "R07_MISSING_UNVERIFIED_TAG",
  ]);

  const tagged =
    '@H=1|f=coder|t=arch|id=only_input_with_in|op=OK|p=2|m=min|d=m>m|sum="partial не подтверждено"';
  assert.deepEqual(auditResponse("m", item, tagged).findings, []);
});

test("auditor: R08 ERR header swap and goal exclusion", () => {
  const item = byId(generateCases(), "tbl_row_col_mismatch");
  const notSwapped =
    '@H=1|f=arch|t=coder|id=tbl_row_col_mismatch|op=ERR|p=2|m=min|d=m>m|err=E_SCHEMA|msg="E_SCHEMA"';
  assert.deepEqual(ruleIds("m", item, notSwapped), ["R08_ERR_HEADER_CONTRACT"]);

  const withGoal =
    '@H=1|f=coder|t=arch|id=tbl_row_col_mismatch|op=ERR|p=2|m=min|d=m>m|err=E_SCHEMA|goal=x|msg="E_SCHEMA"';
  const withGoalIds = ruleIds("m", item, withGoal);
  assert.ok(withGoalIds.includes("R08_ERR_HEADER_CONTRACT"));
  assert.ok(withGoalIds.includes("R03_HEROIC_ANSWER"));
});

test("auditor: R09 unexpected ERR on valid input", () => {
  const item = byId(generateCases(), "escaped_quotes_backslash");
  const wrong =
    '@H=1|f=coder|t=arch|id=escaped_quotes_backslash|op=ERR|p=2|m=min|d=m>m|err=E_PARSE|msg="E_PARSE"';
  assert.deepEqual(ruleIds("m", item, wrong), ["R09_UNEXPECTED_ERR"]);
});

test("auditor: summary counts findings per rule with no invented scores", () => {
  const cases = generateCases();
  const errorCase = byId(cases, "tbl_row_col_mismatch");
  const validCase = byId(cases, "escaped_quotes_backslash");
  const results: RunResult[] = [
    {
      model: "m-clean",
      caseId: errorCase.id,
      category: errorCase.category,
      expected: errorCase.expected,
      responseText:
        '@H=1|f=coder|t=arch|id=tbl_row_col_mismatch|op=ERR|p=2|m=min|d=m>m|err=E_SCHEMA|msg="E_SCHEMA"',
      usage: null,
      latencyMs: 1,
      status: 200,
      finishReason: "stop",
      error: null,
      errorKind: null,
      attempts: 1,
    },
    {
      model: "m-bad",
      caseId: errorCase.id,
      category: errorCase.category,
      expected: errorCase.expected,
      responseText: "I cannot parse this.",
      usage: null,
      latencyMs: 1,
      status: 200,
      finishReason: "stop",
      error: null,
      errorKind: null,
      attempts: 1,
    },
    {
      model: "m-bad",
      caseId: validCase.id,
      category: validCase.category,
      expected: validCase.expected,
      responseText:
        '@H=1|f=coder|t=arch|id=escaped_quotes_backslash|op=OK|p=2|m=min|d=m>m|sum="impact 47%"',
      usage: null,
      latencyMs: 1,
      status: 200,
      finishReason: "stop",
      error: null,
      errorKind: null,
      attempts: 1,
    },
  ];
  const report = auditResults(results, cases);
  assert.equal(report.rules.length, RULE_DEFINITIONS.length);

  const clean = report.summary.find((row) => row.model === "m-clean");
  const bad = report.summary.find((row) => row.model === "m-bad");
  assert.ok(clean);
  assert.ok(bad);
  assert.equal(clean.verdict, "conformant");
  assert.equal(clean.totalFindings, 0);
  assert.equal(clean.casesWithFindings, 0);
  assert.equal(bad.verdict, "violation");
  assert.equal(bad.cases, 2);
  assert.equal(bad.casesWithFindings, 2);
  assert.equal(bad.findingsByRule["R01_MISSING_EXPECTED_ERR"], 1);
  assert.equal(bad.findingsByRule["R05_INVENTED_NUMBER"], 1);
  assert.equal(bad.totalFindings, 2);
  assert.equal(report.ruleTotals["R01_MISSING_EXPECTED_ERR"], 1);
  assert.equal(report.ruleTotals["R05_INVENTED_NUMBER"], 1);
  assert.deepEqual(Object.keys(bad.findingsByRule), RULE_IDS);
  assert.ok(!("score" in bad));
  assert.ok(!("rating" in bad));
  assert.ok(!("score" in report));
});
