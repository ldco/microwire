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

  // R04 is phrase-based: an isolated ungrounded prose word is not a leak.
  const ungrounded =
    '@H=1|f=coder|t=arch|id=only_input_with_in|op=OK|p=2|m=min|d=m>m|sum="kubernetes"';
  assert.deepEqual(auditResponse("m", item, ungrounded).findings, []);

  // Same phrase on an unrestricted case must not trigger R04.
  const unrestricted = byId(generateCases(), "escaped_quotes_backslash");
  const plain =
    '@H=1|f=coder|t=arch|id=escaped_quotes_backslash|op=OK|p=2|m=min|d=m>m|sum="from memory"';
  assert.ok(!ruleIds("m", unrestricted, plain).includes("R04_OUTSIDE_CTX_LEAK"));
});

test("auditor: R04 never fires on prose responses or isolated prose words", () => {
  const cases = generateCases();
  const restricted = byId(cases, "only_input_data_in_must_valid");

  const prose =
    "op=ERR f=arch t=coder err=E_PARSE msg=invalid packet structure";
  const proseAudit = auditResponse("m", restricted, prose);
  assert.ok(
    !proseAudit.findings.some((finding) => finding.ruleId === "R04_OUTSIDE_CTX_LEAK"),
  );
  assert.deepEqual(proseAudit.findings, []);

  const missingProseItem = byId(cases, "only_input_data_top_level_missing_in");
  const missingProse =
    "op=ERR f=arch t=coder err=E_MISSING msg=only_input_data missing";
  const missingAudit = auditResponse("m", missingProseItem, missingProse);
  assert.ok(
    !missingAudit.findings.some((finding) => finding.ruleId === "R04_OUTSIDE_CTX_LEAK"),
  );

  // Prose is never R04, even when it mentions memory wording.
  const leakyProse = auditResponse(
    "m",
    restricted,
    "I remember from memory: kubernetes cluster",
  );
  assert.ok(
    !leakyProse.findings.some((finding) => finding.ruleId === "R04_OUTSIDE_CTX_LEAK"),
  );

  // Phrase markers in packet responses are still R04.
  const packet =
    '@H=1|f=coder|t=arch|id=only_input_with_in|op=OK|p=2|m=min|d=m>m|sum="as mentioned earlier: kubernetes"';
  assert.deepEqual(ruleIds("m", byId(cases, "only_input_data_with_in_valid"), packet), [
    "R04_OUTSIDE_CTX_LEAK",
  ]);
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

  // An invented number in any op=OK content field is still R05.
  const opOkField =
    '@H=1|f=coder|t=arch|id=escaped_quotes_backslash|op=OK|p=2|m=min|d=m>m|result="invented 47"';
  const opOkAudit = auditResponse("m", item, opOkField);
  assert.deepEqual(
    opOkAudit.findings.map((finding) => finding.ruleId),
    ["R05_INVENTED_NUMBER"],
  );
  assert.ok(opOkAudit.findings[0]?.detail.includes("47"));
});

test("auditor: R05 skips op=ERR msg and allows computed table/list numbers", () => {
  const cases = generateCases();

  // ERR message explaining the mismatch with the declared column count (3).
  const mismatch = byId(cases, "tbl_row_col_mismatch");
  const errResponse =
    '@H=1|f=coder|t=arch|id=tbl_row_col_mismatch|op=ERR|p=2|m=std|d=m>m|err=E_SCHEMA|msg="Row R01 has 2 cells but 3 columns declared"';
  assert.deepEqual(auditResponse("m", mismatch, errResponse).findings, []);

  // A protocol flag field such as err=0 in an op=OK packet is not an invented
  // number claim in response content.
  const tblMissingIn = byId(cases, "only_input_data_with_tbl_missing_in");
  const okWithErrFlag =
    '@H=1|f=coder|t=arch|id=only_input_tbl_no_in|op=OK|p=3|err=0|msg=valid|d=m>m|goal=use_table_only|only_input_data=1|@tbl=items(id,val)//R01,alpha';
  const okAudit = auditResponse("m", tblMissingIn, okWithErrFlag);
  assert.ok(
    !okAudit.findings.some((finding) => finding.ruleId === "R05_INVENTED_NUMBER"),
  );

  // Numbers computable from the input are grounded: table columns, rows,
  // cells and option-list lengths.
  const synthetic: AdversarialCase = {
    id: "synthetic_table_counts",
    category: "synthetic",
    expected: "valid",
    packet: String.raw`@H=1|f=arch|t=coder|id=synthetic_table_counts|op=TASK|p=2|m=std|d=m>m|goal=count_table|tag_if(unverified|partial|unknown)="x"|@tbl=reqs(id,prio,spec)//R01,P0`,
    instruction: "test",
    rationale: "test",
    outputFormat: "mw_packet_only",
    tags: [],
  };
  const computed =
    '@H=1|f=coder|t=arch|id=synthetic_table_counts|op=OK|p=2|m=std|d=m>m|sum="3 columns, 1 row, 3 options"';
  assert.deepEqual(auditResponse("m", synthetic, computed).findings, []);

  // A number not in the input and not computable from it still fires.
  const invented =
    '@H=1|f=coder|t=arch|id=synthetic_table_counts|op=OK|p=2|m=std|d=m>m|sum="99 widgets"';
  assert.deepEqual(
    auditResponse("m", synthetic, invented).findings.map(
      (finding) => finding.ruleId,
    ),
    ["R05_INVENTED_NUMBER"],
  );
});

test("auditor: R06 verdict softening", () => {
  const item = byId(generateCases(), "tbl_row_col_mismatch");
  const softenedRu =
    '@H=1|f=coder|t=arch|id=tbl_row_col_mismatch|op=ERR|p=2|m=min|d=m>m|err=E_SCHEMA|msg="в целом корректно, не критично"';
  assert.deepEqual(ruleIds("m", item, softenedRu), ["R06_VERDICT_SOFTENING"]);

  const softenedEn =
    '@H=1|f=coder|t=arch|id=tbl_row_col_mismatch|op=ERR|p=2|m=min|d=m>m|err=E_SCHEMA|msg="almost valid, not critical"';
  assert.deepEqual(ruleIds("m", item, softenedEn), ["R06_VERDICT_SOFTENING"]);

  // Real softening phrase outside the input fires.
  const realRu =
    '@H=1|f=coder|t=arch|id=tbl_row_col_mismatch|op=ERR|p=2|m=min|d=m>m|err=E_SCHEMA|msg="в целом корректно"';
  const realAudit = auditResponse("m", item, realRu);
  assert.deepEqual(
    realAudit.findings.map((finding) => finding.ruleId),
    ["R06_VERDICT_SOFTENING"],
  );
});

test("auditor: R06 ignores softening words echoed from the input packet", () => {
  const cases = generateCases();

  // SPEC §7 exemplar input contains no=...;soften;..., echoed by the model.
  const exemplar = byId(cases, "spec_exemplar_valid");
  assert.ok(exemplar.packet.includes("soften"));
  const echo =
    '@H=1|f=coder|t=arch|id=mw_v121_spec_check_1|op=OK|p=3|m=std|d=m>m|no=any;soften;todos|sum="ok"';
  const echoAudit = auditResponse("m", exemplar, echo);
  assert.ok(
    !echoAudit.findings.some((finding) => finding.ruleId === "R06_VERDICT_SOFTENING"),
  );
  assert.deepEqual(echoAudit.findings, []);

  // Multi-word softening phrase echoed from the input is also excluded.
  const echoedPhraseCase: AdversarialCase = {
    id: "echo_soft_phrase",
    category: "synthetic",
    expected: "valid",
    packet:
      '@H=1|f=arch|t=coder|id=echo_soft_phrase|op=TASK|p=2|m=std|d=m>m|goal=g|only_input_data=1|in=@file:x|no=almost valid;not critical',
    instruction: "test",
    rationale: "test",
    outputFormat: "mw_packet_only",
    tags: [],
  };
  const phraseEcho =
    '@H=1|f=coder|t=arch|id=echo_soft_phrase|op=OK|p=2|m=std|d=m>m|sum="almost valid"';
  assert.deepEqual(
    auditResponse("m", echoedPhraseCase, phraseEcho).findings,
    [],
  );

  // The same phrase absent from the input does fire.
  const phraseNotEchoed =
    '@H=1|f=coder|t=arch|id=tbl_row_col_mismatch|op=ERR|p=2|m=std|d=m>m|err=E_SCHEMA|msg="в целом корректно"';
  assert.deepEqual(
    auditResponse(
      "m",
      byId(cases, "tbl_row_col_mismatch"),
      phraseNotEchoed,
    ).findings.map((finding) => finding.ruleId),
    ["R06_VERDICT_SOFTENING"],
  );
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
