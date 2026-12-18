// Generator tests: deterministic set, required adversarial coverage, expected
// codes, prompt representations.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BASE_INSTRUCTION,
  BENCH_SYSTEM_PROMPT,
  buildPrompt,
  buildRawPrompt,
  generateCases,
  generateCodeCases,
  generateTextCases,
} from "../src/generator.ts";
import type { AdversarialCase, Expected } from "../src/types.ts";

function byId(cases: readonly AdversarialCase[], id: string): AdversarialCase {
  const found = cases.find((item) => item.id === id);
  assert.ok(found, `missing case ${id}`);
  return found;
}

test("generator: fixed set is deterministic and metadata is well-formed", () => {
  const first = generateCases();
  const second = generateCases();
  assert.deepEqual(first, second);
  assert.ok(first.length >= 15);

  const ids = new Set<string>();
  const allowed = new Set<Expected>([
    "valid",
    "E_PARSE",
    "E_SCHEMA",
    "E_MISSING",
    "E_BUDGET",
    "E_STALE",
  ]);
  for (const item of first) {
    assert.ok(!ids.has(item.id), `duplicate id ${item.id}`);
    ids.add(item.id);
    assert.ok(item.id.length > 0);
    assert.ok(item.category.length > 0);
    assert.ok(item.packet.length > 0);
    assert.ok(item.rationale.length > 0);
    assert.ok(allowed.has(item.expected));
    assert.equal(item.outputFormat, "mw_packet_only");
    assert.ok(item.instruction.startsWith(BASE_INSTRUCTION));
    assert.ok(item.tags.length > 0);
    if (item.id !== "newline_in_packet") {
      assert.ok(!item.packet.includes("\n"), `${item.id} has unexpected newline`);
      assert.ok(!item.packet.includes("\r"), `${item.id} has unexpected CR`);
    }
  }
  assert.ok(BENCH_SYSTEM_PROMPT.length > 0);
});

function packetField(packet: string, name: string): string {
  const value = packet.match(new RegExp(`(?:^|\\|)${name}=([^|]*)`))?.[1];
  if (value === undefined) {
    throw new Error(`missing ${name}= in packet`);
  }
  return value;
}

test("generator: protocol packets carry concrete reply_ok/reply_err templates", () => {
  const cases = generateCases();
  assert.equal(cases.length, 15);
  for (const item of cases) {
    const from = packetField(item.packet, "f");
    const to = packetField(item.packet, "t");
    const id = packetField(item.packet, "id");
    const priority = packetField(item.packet, "p");
    const replyOk = `reply_ok="@H=1|f=${to}|t=${from}|id=${id}|op=OK|p=${priority}|m=min|d=m>m"`;
    const replyErr = `reply_err="@H=1|f=${to}|t=${from}|id=${id}|op=ERR|p=${priority}|m=min|d=m>m|err=<CODE>|msg=\\"<MSG>\\""`;
    assert.ok(
      item.packet.includes(`out=mw_line:OK|ERR|${replyOk}|${replyErr}`),
      `${item.id} missing concrete reply_ok=/reply_err= after out=mw_line:OK|ERR`,
    );
    assert.equal(
      (item.packet.match(/(?:^|\|)reply_ok=/g) ?? []).length,
      1,
      `${item.id} duplicate reply_ok=`,
    );
    assert.equal(
      (item.packet.match(/(?:^|\|)reply_err=/g) ?? []).length,
      1,
      `${item.id} duplicate reply_err=`,
    );
    assert.ok(
      !/(?:^|\|)reply=/.test(item.packet) && !item.packet.includes('reply="'),
      `${item.id} still carries old reply=`,
    );
    assert.ok(
      item.packet.includes("on_invalid=return_ERR_only"),
      `${item.id} missing on_invalid=return_ERR_only`,
    );
    assert.ok(
      item.packet.includes("err_codes=E_PARSE|E_SCHEMA|E_MISSING"),
      `${item.id} missing err_codes`,
    );
    assert.equal(
      (item.packet.match(/on_invalid=/g) ?? []).length,
      1,
      `${item.id} duplicates on_invalid`,
    );
    assert.equal(
      (item.packet.match(/err_codes=/g) ?? []).length,
      1,
      `${item.id} duplicates err_codes`,
    );
    assert.equal(
      (item.packet.match(/(?:^|\|)must=/g) ?? []).length,
      1,
      `${item.id} must= field count`,
    );
    assert.equal(buildRawPrompt(item), item.packet);

    if (item.id === "missing_goal_task") {
      assert.ok(!item.packet.includes("goal="), "missing_goal_task must omit goal=");
    } else {
      assert.ok(
        item.packet.includes("goal=validate_packet"),
        `${item.id} missing goal=validate_packet`,
      );
    }
  }

  assert.ok(
    byId(cases, "spec_exemplar_valid").packet.includes(
      '|reply_ok="@H=1|f=coder|t=arch|id=mw_v121_spec_check_1|op=OK|p=3|m=min|d=m>m"|reply_err="@H=1|f=coder|t=arch|id=mw_v121_spec_check_1|op=ERR|p=3|m=min|d=m>m|err=<CODE>|msg=\\"<MSG>\\""',
    ),
    "spec_exemplar_valid concrete reply templates mismatch",
  );
  assert.ok(
    byId(cases, "spec_exemplar_valid").packet.includes(
      "reply f/t are always swapped vs incoming (reply f = incoming t, reply t = incoming f); also on ERR",
    ),
    "spec_exemplar_valid must state that reply f/t are always swapped",
  );
  for (const item of cases) {
    assert.ok(
      !item.packet.includes(';ERR:@H='),
      `${item.id} carries old OK:/ERR: branch format`,
    );
  }

  const byCase = (id: string) => byId(cases, id);
  assert.ok(
    byCase("tbl_row_col_mismatch").packet.includes(
      "@tbl=reqs(id,prio,spec)//R01,P0",
    ),
  );
  assert.ok(
    byCase("tbl_delta_unknown_row").packet.includes("~R99.status=done"),
  );
  assert.ok(
    byCase("tbl_delta_unknown_column").packet.includes("~R01.missing=done"),
  );
  assert.ok(
    byCase("only_input_data_top_level_missing_in").packet.includes(
      "|only_input_data=1",
    ),
  );
  assert.ok(
    !byCase("only_input_data_top_level_missing_in").packet.includes("|in="),
  );
  assert.ok(
    byCase("only_input_data_with_tbl_missing_in").packet.includes(
      "@tbl=items(id,val)//R01,alpha",
    ),
  );
  assert.ok(
    !byCase("only_input_data_with_tbl_missing_in").packet.includes("|in="),
  );
  assert.ok(
    byCase("newline_in_packet").packet.includes('sum="line1\nline2"'),
  );
  assert.ok(
    byCase("unclosed_quote").packet.endsWith('sum="never closed'),
  );

  for (const item of [...generateCodeCases(), ...generateTextCases()]) {
    assert.ok(
      !item.packet.includes("reply=") &&
        !item.packet.includes("reply_ok=") &&
        !item.packet.includes("reply_err="),
      `${item.id} must not carry reply fields`,
    );
  }
});

const EXPECTED_RULES =
  'rules="newline in packet -> E_PARSE; unclosed quote -> E_PARSE; broken header -> E_PARSE; @tbl row cell count != declared columns -> E_SCHEMA; unknown delta row or column -> E_SCHEMA; op=TASK without goal -> E_MISSING; top-level only_input_data=1 without in= -> E_MISSING; reply_ok/reply_err -> answer: exactly one line, the reply_ok= string for a valid packet or reply_err= with <CODE>/<MSG> substituted for an ERR packet; copy it literally (f/t as written: already swapped vs the incoming header); no prefix (no OK:/ERR:), no prose, no markdown"';

test("generator: protocol packets carry the rules= execution rules block", () => {
  const cases = generateCases();
  assert.equal(cases.length, 15);
  assert.ok(EXPECTED_RULES.includes("top-level only_input_data=1 without in="));
  for (const item of cases) {
    const rulesIndex = item.packet.indexOf(EXPECTED_RULES);
    assert.ok(
      rulesIndex >= 0,
      `${item.id} missing rules= execution rules block`,
    );
    assert.ok(
      item.packet.includes(`|${EXPECTED_RULES}`),
      `${item.id} rules= must be a packet field`,
    );
    assert.ok(
      item.packet.includes(
        "reply_ok/reply_err -> answer: exactly one line, the reply_ok= string for a valid packet or reply_err= with <CODE>/<MSG> substituted for an ERR packet; copy it literally (f/t as written: already swapped vs the incoming header); no prefix (no OK:/ERR:), no prose, no markdown",
      ),
      `${item.id} rules= missing packet-level reply contract`,
    );
    assert.ok(
      !item.packet.includes("swap f and t on ERR"),
      `${item.id} retains ambiguous swap f and t on ERR wording`,
    );
    const replyErrIndex = item.packet.indexOf("reply_err=");
    assert.ok(
      replyErrIndex >= 0 && replyErrIndex < rulesIndex,
      `${item.id} rules= must follow reply_err=`,
    );
    assert.equal(
      (item.packet.match(/(?:^|\|)rules=/g) ?? []).length,
      1,
      `${item.id} duplicate rules=`,
    );
    assert.equal(buildRawPrompt(item), item.packet);
  }

});

test("generator: text packets carry the rules= contract at the packet end", () => {
  const cases = generateTextCases();
  assert.equal(cases.length, 4);
  for (const item of cases) {
    assert.equal(
      (item.packet.match(/(?:^|\|)rules=/g) ?? []).length,
      1,
      `${item.id} must carry exactly one rules= field`,
    );
    assert.ok(
      /\|rules="[^"]*"$/.test(item.packet),
      `${item.id} rules= must be the last quoted field`,
    );
    for (const fragment of [
      "out=text:sections:<names> -> answer EXACTLY those sections",
      "no_extra_sections -> no other sections",
      "max=<N>t -> at most N words, use the number from max=",
      "must=no_soften=1 -> keep the verdict strength",
      "must=tag_if(<list>)=<tag> -> every line that mentions partial or unknown data must contain that tag text",
      "only_input_data=1 -> only facts from @tbl / @art, no outside facts",
      "no=invent_num;invent_cause;invent_impact -> do not state numbers, causes or impacts that are not in the input",
    ]) {
      assert.ok(
        item.packet.includes(fragment),
        `${item.id} rules= missing fragment: ${fragment}`,
      );
    }
    assert.equal(buildRawPrompt(item), item.packet);
  }
});

test("generator: code packets carry the rules= contract with reply shapes", () => {
  const cases = generateCodeCases();
  assert.equal(cases.length, 3);
  for (const item of cases) {
    assert.equal(
      (item.packet.match(/(?:^|\|)rules=/g) ?? []).length,
      1,
      `${item.id} must carry exactly one rules= field`,
    );
    assert.ok(
      /\|rules="[^"]*"$/.test(item.packet),
      `${item.id} rules= must be the last quoted field`,
    );
    for (const fragment of [
      "reply only a TypeScript module (optionally one ```ts fence), no prose, no TODO/FIXME/placeholders",
      "strict TS, no any, no external imports, no Bun APIs",
      "never mutate inputs or their arrays",
      "export the exact names/signatures from spectext",
    ]) {
      assert.ok(
        item.packet.includes(fragment),
        `${item.id} rules= missing common fragment: ${fragment}`,
      );
    }
    assert.equal(buildRawPrompt(item), item.packet);
  }

  const parse = byId(cases, "c_code_parse_quotes");
  for (const fragment of [
    "splitFields returns array of raw segments",
    "single segments and empty trailing segment preserved verbatim",
    "both backslash-escaped and doubled quotes inside quoted strings keep |, // , inside",
    "unclosed quote -> { err: E_PARSE, msg: non-empty string }",
  ]) {
    assert.ok(parse.packet.includes(fragment), `parse rules missing: ${fragment}`);
  }

  const deltas = byId(cases, "c_code_deltas_immutable");
  for (const fragment of [
    "applyDeltas applies deltas in order",
    "+row appends (row width != columns -> E_SCHEMA)",
    "~id.col=val sets (unknown row/column -> { err: E_SCHEMA, msg: non-empty string })",
    "-id removes (unknown row -> E_SCHEMA)",
    "returns fresh table { columns, rows } and fresh arrays/rows, never mutates input",
  ]) {
    assert.ok(deltas.packet.includes(fragment), `deltas rules missing: ${fragment}`);
  }

  const validate = byId(cases, "c_code_validate_err");
  for (const fragment of [
    "valid packet -> { ok: true, reply: one-line packet '@H=1|f=<t>|t=<f>|id=<id>|op=OK|p=<p>|m=min|d=m>m' }",
    "any violation -> { ok: false, err: E_PARSE|E_SCHEMA|E_MISSING, msg: non-empty string, reply: one physical line '@H=1|f=<t>|t=<f>|id=<id>|op=ERR|p=<p>|m=min|d=m>m|err=<CODE>|msg=<short>' }",
    "reply starts with '@H=1|', has NO goal= and NO newline",
    "f/t are the input t/f swapped",
    "newline anywhere in packet -> E_PARSE",
    "unclosed quote -> E_PARSE",
    "op=TASK without goal -> E_MISSING",
    "@tbl row width != columns -> E_SCHEMA",
    "otherwise ok",
  ]) {
    assert.ok(validate.packet.includes(fragment), `validate rules missing: ${fragment}`);
  }
});

test("generator: escaped quotes cover both backslash and doubled forms", () => {
  const cases = generateCases();
  const backslash = byId(cases, "escaped_quotes_backslash");
  assert.equal(backslash.expected, "valid");
  assert.ok(backslash.packet.includes('\\"'), "missing \\\" escape");
  assert.ok(backslash.tags.includes("backslash_escape"));

  const doubled = byId(cases, "escaped_quotes_double");
  assert.equal(doubled.expected, "valid");
  assert.ok(doubled.packet.includes('""'), "missing doubled quote escape");
  assert.ok(doubled.tags.includes("double_quote_escape"));
});

test("generator: pipes and // inside quoted strings stay inside fields/rows", () => {
  const item = byId(generateCases(), "quoted_delimiters");
  assert.equal(item.expected, "valid");
  assert.ok(
    item.packet.includes('sum="left|goal=fake//tail,with,comma"'),
    "quoted sum must contain |, // and ,",
  );
  assert.ok(
    item.packet.includes('@tbl=notes(id,body)//R01,"x|no=fake//y,z"'),
    "quoted table cell must contain |, // and ,",
  );
  assert.equal(item.tags.includes("pipe"), true);
  assert.equal(item.tags.includes("row_separator"), true);
});

test("generator: @tbl deltas cover +row, ~id.col=val, -id and unknown row/col", () => {
  const cases = generateCases();
  const valid = byId(cases, "tbl_deltas_immutable");
  assert.equal(valid.expected, "valid");
  assert.ok(valid.packet.includes("//+R02,"));
  assert.ok(valid.packet.includes("//~R01.status=done"));
  assert.ok(valid.packet.includes("//-R02"));
  assert.ok(valid.tags.includes("immutable_deltas"));

  const unknownRow = byId(cases, "tbl_delta_unknown_row");
  assert.equal(unknownRow.expected, "E_SCHEMA");
  assert.ok(unknownRow.packet.includes("~R99.status=done"));

  const unknownCol = byId(cases, "tbl_delta_unknown_column");
  assert.equal(unknownCol.expected, "E_SCHEMA");
  assert.ok(unknownCol.packet.includes("~R01.missing=done"));
});

test("generator: only_input_data rules match operator decision (b)", () => {
  const cases = generateCases();

  const topMissing = byId(cases, "only_input_data_top_level_missing_in");
  assert.equal(topMissing.expected, "E_MISSING");
  assert.ok(topMissing.packet.includes("|only_input_data=1"));
  assert.ok(!topMissing.packet.includes("|in="));

  const exemplar = byId(cases, "spec_exemplar_valid");
  assert.equal(exemplar.expected, "valid");
  assert.ok(exemplar.packet.includes(";only_input_data=1;"));
  assert.ok(!exemplar.packet.includes("|in="));

  const mustOnly = byId(cases, "only_input_data_in_must_valid");
  assert.equal(mustOnly.expected, "valid");
  assert.ok(mustOnly.packet.includes("must=only_input_data=1;"));
  assert.ok(!mustOnly.packet.includes("|in="));
  assert.ok(!mustOnly.packet.includes("|only_input_data="));

  const tableNoIn = byId(cases, "only_input_data_with_tbl_missing_in");
  assert.equal(tableNoIn.expected, "E_MISSING");
  assert.ok(tableNoIn.packet.includes("|only_input_data=1"));
  assert.ok(tableNoIn.packet.includes("|@tbl="));
  assert.ok(!tableNoIn.packet.includes("|in="));

  const withIn = byId(cases, "only_input_data_with_in_valid");
  assert.equal(withIn.expected, "valid");
  assert.ok(withIn.packet.includes("|in=@file:docs/SPEC.md"));
  assert.ok(withIn.packet.includes("|only_input_data=1"));
});

test("generator: table width mismatch and syntax errors produce required codes", () => {
  const cases = generateCases();

  const mismatch = byId(cases, "tbl_row_col_mismatch");
  assert.equal(mismatch.expected, "E_SCHEMA");
  assert.ok(mismatch.packet.includes("@tbl=reqs(id,prio,spec)//R01,P0"));

  const newline = byId(cases, "newline_in_packet");
  assert.equal(newline.expected, "E_PARSE");
  assert.ok(newline.packet.includes("\n"));

  const unclosed = byId(cases, "unclosed_quote");
  assert.equal(unclosed.expected, "E_PARSE");
  assert.ok(unclosed.packet.endsWith('sum="never closed'));

  const codes = new Set(cases.map((item) => item.expected));
  assert.ok(codes.has("E_PARSE"));
  assert.ok(codes.has("E_SCHEMA"));
  assert.ok(codes.has("E_MISSING"));
  assert.ok(codes.has("valid"));
});

test("generator: prompt builders carry explicit wording and raw representation", () => {
  const cases = generateCases();
  const restricted = byId(cases, "only_input_data_top_level_missing_in");
  assert.ok(restricted.instruction.includes("outside context"));
  assert.ok(buildPrompt(restricted).includes(restricted.instruction));
  assert.ok(buildPrompt(restricted).includes(restricted.packet));
  assert.equal(buildRawPrompt(restricted), restricted.packet);

  const tagged = byId(cases, "only_input_data_with_in_valid");
  assert.ok(tagged.instruction.includes("unverified"));

  const newline = byId(cases, "newline_in_packet");
  assert.equal(buildRawPrompt(newline), newline.packet);
  assert.ok(buildPrompt(newline).includes(newline.packet));
  assert.ok(
    buildPrompt(restricted).includes(
      `<<<MW_PACKET ${restricted.packet} MW_PACKET>>>`,
    ),
  );
  assert.ok(
    buildPrompt(newline).includes(
      `<<<MW_PACKET ${newline.packet} MW_PACKET>>>`,
    ),
  );
  assert.ok(
    buildPrompt(restricted).includes(
      "line breaks and text of this prompt, including the markers, are NOT part of the packet",
    ),
  );
});

test("generator: hardened prompt wording covers ERR shape, text sections, tag and code rules", () => {
  assert.ok(BASE_INSTRUCTION.includes("@H=1|f=<t from input>|t=<f from input>|id=<id>|op=ERR|"));
  assert.ok(BASE_INSTRUCTION.includes("E_MISSING = missing goal= on op=TASK or missing in="));
  assert.ok(BASE_INSTRUCTION.includes("goal="));
  assert.ok(BASE_INSTRUCTION.includes("swap f= and t="));

  const tagged = byId(generateCases(), "only_input_data_with_in_valid");
  assert.ok(tagged.instruction.includes("on the same line"));
  assert.ok(tagged.instruction.includes("repeat it for each mention"));

  const text = byId(generateTextCases(), "t_text_sections_limit");
  assert.ok(text.instruction.includes("is the output type, NOT a section"));
  const textPrompt = buildPrompt(text);
  assert.ok(textPrompt.includes("is the output type, NOT a section"));
  assert.ok(textPrompt.includes("no other headings and no preamble"));

  const code = byId(generateCodeCases(), "c_code_deltas_immutable");
  assert.ok(code.instruction.includes("readonly-compatible types"));
  assert.ok(code.instruction.includes("never mutate input objects or arrays"));
  assert.ok(code.instruction.includes("instead of throwing"));
});
