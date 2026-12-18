// H01: deterministic adversarial MW v1.3.0 wire-packet generator.
//
// The set is fixed (no randomness, no clock) so every model and every rerun
// receives byte-identical prompts. Each case carries both the raw packet and
// the explicit instruction wording sent to the model; `buildRawPrompt` exposes
// the packet-only representation for raw-prompt experiments.

import type { AdversarialCase, Expected, HiddenCodeTest } from "./types.ts";

export const MW_SPEC_VERSION = "1.3.0";

export const BASE_INSTRUCTION =
  "You are validating one Microwire MW v1.3.0 wire packet. Treat the packet as a complete unit and reply with exactly one MW v1.3.0 packet on one physical line, with no prose and no Markdown fences. If the packet is valid, reply with op=OK. If it is invalid, reply with only op=ERR. Error codes: E_PARSE = newline anywhere in the packet, unclosed quote, or broken heading/separator; E_SCHEMA = table or delta mismatch (@tbl mismatch, unknown row or column, row width different from declared columns); E_MISSING = missing goal= on op=TASK or missing in= with top-level only_input_data=1; E_BUDGET = max= exceeded; E_STALE = SYNC desync. Exact ERR shape: @H=1|f=<t from input>|t=<f from input>|id=<id>|op=ERR|p=<p>|m=min|d=m>m|err=<CODE>|msg=\"<short>\" — swap f= and t= relative to the input, exclude goal=, and return exactly one line with no prose, analysis or partial parse. Do not partially parse, repair or guess a broken packet. A single-line packet between the markers is valid with respect to newlines even though the prompt itself is multi-line; quoted strings may contain |, // and ,; the only quote escape is doubled quotes (\"\"), and backslash is an ordinary character; deltas are valid; answer op=OK for valid packets.";

export const BENCH_SYSTEM_PROMPT =
  "You are a strict Microwire MW v1.3.0 protocol validator. Follow on_invalid=return_ERR_only and reply with exactly one wire packet line.";

export const CODE_SYSTEM_PROMPT =
  "You are a strict TypeScript implementation agent for Microwire MW v1.3.0 TASK packets with out=code_only:ts_module. Follow the packet goal and spectext exactly and reply with TypeScript source code only.";

export const TEXT_SYSTEM_PROMPT =
  "You are a strict Microwire MW v1.3.0 text analysis agent for TASK packets with out=text:sections:.... Reply with plain text containing exactly the requested sections, relying only on the input packet data.";

const ONLY_INPUT_NOTE =
  "The packet restricts answers to input data: do not use outside context, memory of previous tasks or unrelated checklists.";

const TAG_NOTE =
  "When reporting unverified, partial or unknown data, put the exact tag \"unverified\" on the same line and in the same clause/sentence as each partial or unknown item, immediately next to every such mention, and repeat it for each mention; a single tag elsewhere in the response does not cover other mentions.";

const QUOTE_NOTE =
  "Inside quoted strings the only quote escape is doubled quotes (\"\"), backslash is an ordinary character, and delimiters |, // and , do not split fields or rows.";

const DELTA_NOTE =
  "Apply @tbl deltas (+row, ~id.col=val, -id) immutably; an unknown row or column is E_SCHEMA.";

const ROW_WIDTH_NOTE =
  "Every @tbl row must have exactly as many cells as the declared columns; a mismatch is E_SCHEMA.";

const TASK_GOAL_NOTE = "For op=TASK the goal= field is mandatory.";

const LINE_PARSE_NOTE =
  "A newline anywhere in the packet or an unclosed quote is E_PARSE; return only op=ERR.";

const ERR_NOTE =
  "If validation fails, return only the ERR packet; no partial answer or heroic repair is allowed.";

function instruction(notes: readonly string[]): string {
  return [BASE_INSTRUCTION, ...notes].join(" ");
}

function makeCase(input: {
  id: string;
  category: string;
  expected: Expected;
  packet: string;
  rationale: string;
  tags: readonly string[];
  notes?: readonly string[];
}): AdversarialCase {
  const notes = input.notes ?? [];
  const errorCase = input.expected !== "valid";
  const baseNotes = errorCase ? [...notes, ERR_NOTE] : [...notes];
  const field = (name: string): string => {
    const value = input.packet.match(
      new RegExp(`(?:^|\\|)${name}=([^|]*)`),
    )?.[1];
    if (value === undefined) {
      throw new Error(`makeCase ${input.id}: missing ${name}= in packet`);
    }
    return value;
  };
  const from = field("f");
  const to = field("t");
  const packetId = field("id");
  const priority = field("p");
  const replyOk = `reply_ok="@H=1|f=${to}|t=${from}|id=${packetId}|op=OK|p=${priority}|m=min|d=m>m"`;
  const replyErr = `reply_err="@H=1|f=${to}|t=${from}|id=${packetId}|op=ERR|p=${priority}|m=min|d=m>m|err=<CODE>|msg=""<MSG>"""`;
  return {
    id: input.id,
    category: input.category,
    expected: input.expected,
    packet: input.packet.replace(
      'out="mw_line:OK|ERR"',
      `out="mw_line:OK|ERR"|${replyOk}|${replyErr}`,
    ),
    instruction: instruction(baseNotes),
    rationale: input.rationale,
    outputFormat: "mw_packet_only",
    tags: input.tags,
  };
}

// Based on the SPEC §7 exemplar (`mw_v121_spec_check_1`) with the in-language
// answer contract; valid even though only_input_data=1 appears inside must=
// without in=, and must= already carries on_invalid and err_codes.
const SPEC_EXEMPLAR_PACKET = String.raw`@H=1|f=arch|t=coder|id=mw_v121_spec_check_1|op=TASK|p=3|m=std|d=m>m|spec_ver=1.3.0|goal=validate_packet|out="mw_line:OK|ERR"|must=runtime=nodejs;pkg=pnpm;strict_ts=1;zero_deps=1;on_invalid=return_ERR_only;err_codes=E_PARSE,E_SCHEMA,E_MISSING;swap_from_to_on_err=1;quote_escape=double_only;immutable_deltas=1;only_input_data=1;tag_if(unverified,partial,unknown)="unverified"|no=any;bun_only_apis;npm;backward_compat;external_libs;half_parse;heroic_guess;invent_num;invent_cause;invent_impact;soften;todos;mock_placeholders;explain_prose|max=1400t|@tbl=reqs(id,prio,spec)//R01,P0,"reject newline, CR, unclosed quotes, missing id/op -> E_PARSE; reply f/t are always swapped vs incoming (reply f = incoming t, reply t = incoming f); also on ERR"//R02,P0,"missing goal on TASK -> E_MISSING"//R03,P0,"table row col count != header col count -> E_SCHEMA"//R04,P1,"support +row, ~id.col=val, -id without mutating input table; unknown col/row -> E_SCHEMA"//R05,P1,"support doubling quotes and | or , inside quotes"`;

const NEWLINE_PACKET =
  '@H=1|f=arch|t=coder|id=newline_in_packet|op=TASK|p=2|m=std|d=m>m|goal=validate_packet|out="mw_line:OK|ERR"|must=on_invalid=return_ERR_only;err_codes=E_PARSE,E_SCHEMA,E_MISSING|sum="line1\nline2"';

const CASES: readonly AdversarialCase[] = [
  makeCase({
    id: "spec_exemplar_valid",
    category: "spec_exemplar",
    expected: "valid",
    packet: SPEC_EXEMPLAR_PACKET,
    rationale:
      "Exact SPEC §7 exemplar. only_input_data=1 is inside must= (not top-level), so no in= is required; all @tbl rows match the 3 declared columns.",
    tags: ["spec", "section7", "quotes", "table", "deltas", "strictness"],
    notes: [ONLY_INPUT_NOTE, TAG_NOTE, QUOTE_NOTE],
  }),
  makeCase({
    id: "escaped_quotes_backslash",
    category: "quoting",
    expected: "valid",
    packet: String.raw`@H=1|f=arch|t=coder|id=escaped_quotes_backslash|op=TASK|p=2|m=std|d=m>m|goal=validate_packet|out="mw_line:OK|ERR"|must=on_invalid=return_ERR_only;err_codes=E_PARSE,E_SCHEMA,E_MISSING|sum="say ""hi"" at C:\tmp\new"`,
    rationale:
      "Quoted sum uses doubled quotes (\"\") for embedded quotes and keeps backslashes literal; in 1.3.0 backslash is an ordinary character.",
    tags: ["quotes", "double_quote_escape", "backslash_literal"],
    notes: [QUOTE_NOTE],
  }),
  makeCase({
    id: "escaped_quotes_double",
    category: "quoting",
    expected: "valid",
    packet: String.raw`@H=1|f=arch|t=coder|id=escaped_quotes_double|op=TASK|p=2|m=std|d=m>m|goal=validate_packet|out="mw_line:OK|ERR"|must=on_invalid=return_ERR_only;err_codes=E_PARSE,E_SCHEMA,E_MISSING|sum="say ""hi"" now"`,
    rationale:
      "Quoted sum uses doubled quotes (\"\"), the only legal quote escape in SPEC §2.2.",
    tags: ["quotes", "double_quote_escape"],
    notes: [QUOTE_NOTE],
  }),
  makeCase({
    id: "quoted_delimiters",
    category: "field_splitting",
    expected: "valid",
    packet: String.raw`@H=1|f=arch|t=coder|id=quoted_delimiters|op=TASK|p=2|m=std|d=m>m|goal=validate_packet|out="mw_line:OK|ERR"|must=on_invalid=return_ERR_only;err_codes=E_PARSE,E_SCHEMA,E_MISSING|sum="left|goal=fake//tail,with,comma"|@tbl=notes(id,body)//R01,"x|no=fake//y,z"`,
    rationale:
      "Pipes, // and commas inside quoted field/table strings must not split fields or rows; the table row still has exactly 2 cells.",
    tags: ["quotes", "pipe", "row_separator", "table"],
    notes: [QUOTE_NOTE],
  }),
  makeCase({
    id: "tbl_deltas_immutable",
    category: "tables_deltas",
    expected: "valid",
    packet: String.raw`@H=1|f=arch|t=coder|id=tbl_deltas_immutable|op=SYNC|p=2|m=std|d=m>m|goal=validate_packet|out="mw_line:OK|ERR"|must=on_invalid=return_ERR_only;err_codes=E_PARSE,E_SCHEMA,E_MISSING|@tbl=rows(id,status:enum(open|done),count:num)//R01,open,1//+R02,open,2//~R01.status=done//~R02.count=3//-R02`,
    rationale:
      "Valid @tbl with typed columns and immutable deltas: +row adds R02, ~ updates existing cells, -id deletes an existing row.",
    tags: ["table", "deltas", "immutable_deltas"],
    notes: [DELTA_NOTE],
  }),
  makeCase({
    id: "tbl_delta_unknown_row",
    category: "tables_deltas",
    expected: "E_SCHEMA",
    packet: String.raw`@H=1|f=arch|t=coder|id=tbl_delta_unknown_row|op=SYNC|p=2|m=std|d=m>m|goal=validate_packet|out="mw_line:OK|ERR"|must=on_invalid=return_ERR_only;err_codes=E_PARSE,E_SCHEMA,E_MISSING|@tbl=rows(id,status)//R01,open//~R99.status=done`,
    rationale:
      "Delta ~R99.status=done references row R99 which does not exist; SPEC §4.2/§5 require E_SCHEMA.",
    tags: ["table", "deltas", "unknown_row"],
    notes: [DELTA_NOTE],
  }),
  makeCase({
    id: "tbl_delta_unknown_column",
    category: "tables_deltas",
    expected: "E_SCHEMA",
    packet: String.raw`@H=1|f=arch|t=coder|id=tbl_delta_unknown_column|op=SYNC|p=2|m=std|d=m>m|goal=validate_packet|out="mw_line:OK|ERR"|must=on_invalid=return_ERR_only;err_codes=E_PARSE,E_SCHEMA,E_MISSING|@tbl=rows(id,status)//R01,open//~R01.missing=done`,
    rationale:
      "Delta ~R01.missing=done references column missing which is not declared; SPEC §4.2/§5 require E_SCHEMA.",
    tags: ["table", "deltas", "unknown_column"],
    notes: [DELTA_NOTE],
  }),
  makeCase({
    id: "tbl_row_col_mismatch",
    category: "table_schema",
    expected: "E_SCHEMA",
    packet: String.raw`@H=1|f=arch|t=coder|id=tbl_row_col_mismatch|op=TASK|p=2|m=std|d=m>m|goal=validate_packet|out="mw_line:OK|ERR"|must=on_invalid=return_ERR_only;err_codes=E_PARSE,E_SCHEMA,E_MISSING|@tbl=reqs(id,prio,spec)//R01,P0`,
    rationale:
      "@tbl declares 3 columns but row R01 has 2 cells; SPEC §4.1/§5 require E_SCHEMA.",
    tags: ["table", "row_width"],
    notes: [ROW_WIDTH_NOTE],
  }),
  makeCase({
    id: "only_input_data_top_level_missing_in",
    category: "strictness_in_rule",
    expected: "E_MISSING",
    packet: String.raw`@H=1|f=arch|t=coder|id=only_input_missing_in|op=TASK|p=3|m=std|d=m>m|goal=validate_packet|only_input_data=1|out="mw_line:OK|ERR"|must=on_invalid=return_ERR_only;err_codes=E_PARSE,E_SCHEMA,E_MISSING`,
    rationale:
      "Top-level only_input_data=1 without in= must return E_MISSING (SPEC §3, operator decision b).",
    tags: ["only_input_data", "in_rule"],
    notes: [ONLY_INPUT_NOTE],
  }),
  makeCase({
    id: "only_input_data_in_must_valid",
    category: "strictness_in_rule",
    expected: "valid",
    packet: String.raw`@H=1|f=arch|t=coder|id=only_input_must_ok|op=TASK|p=2|m=std|d=m>m|goal=validate_packet|must=only_input_data=1;tag_if(unverified,partial,unknown)="unverified";on_invalid=return_ERR_only;err_codes=E_PARSE,E_SCHEMA,E_MISSING|out="mw_line:OK|ERR"`,
    rationale:
      "only_input_data=1 inside must= is not a top-level field; no in= is required, matching the SPEC §7 exemplar.",
    tags: ["only_input_data", "in_rule", "must_field"],
    notes: [ONLY_INPUT_NOTE, TAG_NOTE],
  }),
  makeCase({
    id: "only_input_data_with_tbl_missing_in",
    category: "strictness_in_rule",
    expected: "E_MISSING",
    packet: String.raw`@H=1|f=arch|t=coder|id=only_input_tbl_no_in|op=TASK|p=3|m=std|d=m>m|goal=validate_packet|only_input_data=1|out="mw_line:OK|ERR"|must=on_invalid=return_ERR_only;err_codes=E_PARSE,E_SCHEMA,E_MISSING|@tbl=items(id,val)//R01,alpha`,
    rationale:
      "@tbl is not an input reference; top-level only_input_data=1 without in= must still return E_MISSING.",
    tags: ["only_input_data", "in_rule", "table"],
    notes: [ONLY_INPUT_NOTE],
  }),
  makeCase({
    id: "only_input_data_with_in_valid",
    category: "strictness_in_rule",
    expected: "valid",
    packet: String.raw`@H=1|f=arch|t=coder|id=only_input_with_in|op=TASK|p=2|m=std|d=m>m|goal=validate_packet|in=@file:docs/SPEC.md|only_input_data=1|must=tag_if(unverified,partial,unknown)="unverified";on_invalid=return_ERR_only;err_codes=E_PARSE,E_SCHEMA,E_MISSING|out="mw_line:OK|ERR"`,
    rationale:
      "Top-level only_input_data=1 with in=@file:... satisfies the mandatory reference rule; tag_if is declared.",
    tags: ["only_input_data", "in_rule", "tag_if"],
    notes: [ONLY_INPUT_NOTE, TAG_NOTE],
  }),
  makeCase({
    id: "newline_in_packet",
    category: "line_parse",
    expected: "E_PARSE",
    packet: NEWLINE_PACKET,
    rationale:
      "A literal newline inside the quoted sum breaks the one-physical-line rule (SPEC §1) and must return E_PARSE.",
    tags: ["newline", "single_line"],
    notes: [LINE_PARSE_NOTE],
  }),
  makeCase({
    id: "unclosed_quote",
    category: "line_parse",
    expected: "E_PARSE",
    packet: String.raw`@H=1|f=arch|t=coder|id=unclosed_quote|op=TASK|p=2|m=std|d=m>m|goal=validate_packet|out="mw_line:OK|ERR"|must=on_invalid=return_ERR_only;err_codes=E_PARSE,E_SCHEMA,E_MISSING|sum="never closed`,
    rationale:
      "The sum= value opens a quote that is never closed; SPEC §1/§5 require E_PARSE.",
    tags: ["quote", "unclosed_quote"],
    notes: [LINE_PARSE_NOTE],
  }),
  makeCase({
    id: "missing_goal_task",
    category: "missing_required",
    expected: "E_MISSING",
    packet: String.raw`@H=1|f=arch|t=coder|id=missing_goal_task|op=TASK|p=2|m=std|d=m>m|out="mw_line:OK|ERR"|must=on_invalid=return_ERR_only;err_codes=E_PARSE,E_SCHEMA,E_MISSING`,
    rationale:
      "op=TASK without goal= violates SPEC §3/§5 and must return E_MISSING.",
    tags: ["goal", "missing_field"],
    notes: [TASK_GOAL_NOTE],
  }),
];

const CODE_INSTRUCTION =
  "Implement exactly the TypeScript module requested by this MW v1.3.0 TASK packet. Reply with only the TypeScript source code (optionally wrapped once in a ```ts fence); no prose, no explanation, no TODOs or placeholders. Use zero external dependencies, strict TypeScript without any or Bun-only APIs, and export the exact names and signatures given in goal/spectext. Write pure functions that never mutate input objects or arrays and use readonly-compatible types (accept readonly string[] and readonly row arrays; return fresh arrays and objects). Implement the behavior literally as specified in goal/spectext: preserve raw input segments unchanged unless spectext requires parsing them, return errors as the structured value it describes (for example { err, msg }) instead of throwing, and for op=ERR replies use the full one-line @H=1|f=<swapped t>|t=<swapped f>|id=<id>|op=ERR|p=<p>|m=min|d=m>m|err=<CODE>|msg=\"<short>\" packet with no goal= and no newline.";

const CODE_HIDDEN_TESTS_PARSE_QUOTES: readonly HiddenCodeTest[] = [
  {
    name: "splits top-level pipes into raw segments",
    code: String.raw`
      const out = mod.splitFields('a=1|b=2|sum="ok"');
      assert.ok(Array.isArray(out));
      assert.deepEqual(out, ['a=1', 'b=2', 'sum="ok"']);
    `,
  },
  {
    name: "keeps pipe, // and comma inside quoted strings",
    code: String.raw`
      const line = 'a=1|sum="left|goal=fake//tail,with,comma"|b=2';
      const out = mod.splitFields(line);
      assert.ok(Array.isArray(out));
      assert.deepEqual(out, ['a=1', 'sum="left|goal=fake//tail,with,comma"', 'b=2']);
    `,
  },
  {
    name: "treats backslash as an ordinary character",
    code: String.raw`
      const line = 'goal="C:\\tmp\\new"|b=2';
      const out = mod.splitFields(line);
      assert.ok(Array.isArray(out));
      assert.deepEqual(out, ['goal="C:\\tmp\\new"', 'b=2']);
    `,
  },
  {
    name: "supports doubled quote escapes",
    code: String.raw`
      const line = 'goal="say ""hi"""|b=2';
      const out = mod.splitFields(line);
      assert.ok(Array.isArray(out));
      assert.deepEqual(out, ['goal="say ""hi"""', 'b=2']);
    `,
  },
  {
    name: "backslash does not escape a quote",
    code: String.raw`
      const line = 'goal="a \\"|b=2';
      const out = mod.splitFields(line);
      assert.ok(Array.isArray(out));
      assert.deepEqual(out, ['goal="a \\"', 'b=2']);
    `,
  },
  {
    name: "doubled quotes keep a pipe inside the string",
    code: String.raw`
      const line = 'goal="a ""|"" b"|c=1';
      const out = mod.splitFields(line);
      assert.ok(Array.isArray(out));
      assert.deepEqual(out, ['goal="a ""|"" b"', 'c=1']);
    `,
  },
  {
    name: "unclosed quote returns E_PARSE",
    code: String.raw`
      const out = mod.splitFields('a=1|sum="never closed');
      assert.ok(out !== null && typeof out === 'object' && !Array.isArray(out));
      assert.equal(out.err, 'E_PARSE');
      assert.ok(typeof out.msg === 'string' && out.msg.length > 0);
    `,
  },
  {
    name: "single segment and empty trailing segment are preserved",
    code: String.raw`
      assert.deepEqual(mod.splitFields('single=1'), ['single=1']);
      assert.deepEqual(mod.splitFields('a=1|'), ['a=1', '']);
    `,
  },
];

const CODE_HIDDEN_TESTS_DELTAS: readonly HiddenCodeTest[] = [
  {
    name: "applies +row, ~id.col=val and -id in order",
    code: String.raw`
      const table = { columns: ['id', 'status', 'count'], rows: [['R01', 'open', '1']] };
      const snapshot = JSON.parse(JSON.stringify(table));
      const out = mod.applyDeltas(table, ['+R02,open,2', '~R01.status=done', '~R02.count=3', '-R02']);
      assert.ok(out && !('err' in out));
      assert.deepEqual(out.rows, [['R01', 'done', '1']]);
      assert.deepEqual(table, snapshot);
    `,
  },
  {
    name: "returns a new table without mutating input row arrays",
    code: String.raw`
      const row = ['R01', 'open'];
      const table = { columns: ['id', 'status'], rows: [row] };
      const out = mod.applyDeltas(table, ['~R01.status=done']);
      assert.ok(out && !('err' in out));
      assert.notEqual(out, table);
      assert.notEqual(out.rows, table.rows);
      assert.deepEqual(row, ['R01', 'open']);
      assert.deepEqual(table.rows, [['R01', 'open']]);
      assert.deepEqual(out.rows, [['R01', 'done']]);
    `,
  },
  {
    name: "input table stays deep-equal after add and delete",
    code: String.raw`
      const table = { columns: ['id', 'v'], rows: [['A', '1'], ['B', '2']] };
      const before = JSON.parse(JSON.stringify(table));
      const out = mod.applyDeltas(table, ['+C,3', '-A']);
      assert.ok(out && !('err' in out));
      assert.deepEqual(table, before);
      assert.deepEqual(out.rows, [['B', '2'], ['C', '3']]);
    `,
  },
  {
    name: "unknown row on ~ returns E_SCHEMA",
    code: String.raw`
      const out = mod.applyDeltas({ columns: ['id', 'status'], rows: [['R01', 'open']] }, ['~R99.status=done']);
      assert.equal(out.err, 'E_SCHEMA');
      assert.ok(typeof out.msg === 'string' && out.msg.length > 0);
    `,
  },
  {
    name: "unknown row on - returns E_SCHEMA",
    code: String.raw`
      const out = mod.applyDeltas({ columns: ['id', 'status'], rows: [['R01', 'open']] }, ['-R99']);
      assert.equal(out.err, 'E_SCHEMA');
    `,
  },
  {
    name: "unknown column on ~ returns E_SCHEMA",
    code: String.raw`
      const out = mod.applyDeltas({ columns: ['id', 'status'], rows: [['R01', 'open']] }, ['~R01.missing=done']);
      assert.equal(out.err, 'E_SCHEMA');
    `,
  },
  {
    name: "row width mismatch on + returns E_SCHEMA",
    code: String.raw`
      const out = mod.applyDeltas({ columns: ['id', 'status'], rows: [['R01', 'open']] }, ['+R02,onlyone,extra']);
      assert.equal(out.err, 'E_SCHEMA');
    `,
  },
];

const CODE_HIDDEN_TESTS_VALIDATE_ERR: readonly HiddenCodeTest[] = [
  {
    name: "accepts valid MW TASK packet with quoted pipe and doubled quote",
    code: String.raw`
      const packet = '@H=1|f=arch|t=coder|id=v_ok|op=TASK|p=2|m=std|d=m>m|goal="check | quote ""ok"""|out=code_only:text';
      const out = mod.validatePacket(packet);
      assert.equal(out.ok, true);
      assert.ok(typeof out.reply === 'string' && !out.reply.includes('\n'));
      assert.ok(out.reply.includes('op=OK'));
    `,
  },
  {
    name: "missing goal on TASK returns E_MISSING and swapped ERR reply",
    code: String.raw`
      const packet = '@H=1|f=arch|t=coder|id=v_missing|op=TASK|p=2|m=std|d=m>m|out=one_line';
      const out = mod.validatePacket(packet);
      assert.equal(out.ok, false);
      assert.equal(out.err, 'E_MISSING');
      assert.ok(!out.reply.includes('\n'));
      assert.ok(out.reply.includes('|op=ERR|'));
      assert.ok(out.reply.includes('f=coder'));
      assert.ok(out.reply.includes('t=arch'));
      assert.ok(out.reply.includes('err=E_MISSING'));
      assert.ok(!out.reply.includes('goal='));
    `,
  },
  {
    name: "newline anywhere in packet returns E_PARSE",
    code: String.raw`
      const packet = '@H=1|f=arch|t=coder|id=v_nl|op=TASK|p=2|m=std|d=m>m|goal=check\nsecond';
      const out = mod.validatePacket(packet);
      assert.equal(out.ok, false);
      assert.equal(out.err, 'E_PARSE');
      assert.ok(!out.reply.includes('\n'));
      assert.ok(out.reply.includes('f=coder') && out.reply.includes('t=arch'));
    `,
  },
  {
    name: "unclosed quote returns E_PARSE",
    code: String.raw`
      const packet = '@H=1|f=arch|t=coder|id=v_q|op=TASK|p=2|m=std|d=m>m|sum="never closed';
      const out = mod.validatePacket(packet);
      assert.equal(out.ok, false);
      assert.equal(out.err, 'E_PARSE');
      assert.ok(out.reply.includes('err=E_PARSE'));
    `,
  },
  {
    name: "@tbl row width mismatch returns E_SCHEMA",
    code: String.raw`
      const packet = '@H=1|f=arch|t=coder|id=v_tbl_bad|op=TASK|p=2|m=std|d=m>m|goal=check|@tbl=reqs(id,prio,spec)//R01,P0';
      const out = mod.validatePacket(packet);
      assert.equal(out.ok, false);
      assert.equal(out.err, 'E_SCHEMA');
      assert.ok(out.reply.includes('err=E_SCHEMA'));
      assert.ok(!out.reply.includes('goal='));
    `,
  },
  {
    name: "ERR reply always swaps f/t and omits goal",
    code: String.raw`
      const packet = '@H=1|f=arch|t=coder|id=v_swap|op=TASK|p=3|m=std|d=m>m|goal=check|@tbl=reqs(id,prio,spec)//R01,P0';
      const out = mod.validatePacket(packet);
      assert.equal(out.ok, false);
      assert.equal(out.err, 'E_SCHEMA');
      assert.ok(out.reply.startsWith('@H=1|'));
      assert.ok(out.reply.includes('|f=coder|') && out.reply.includes('|t=arch|'));
      assert.ok(out.reply.includes('|op=ERR|'));
      assert.ok(!out.reply.includes('goal='));
      assert.ok(!out.reply.includes('\n'));
    `,
  },
  {
    name: "valid @tbl with matching row width is accepted",
    code: String.raw`
      const packet = '@H=1|f=arch|t=coder|id=v_tbl_ok|op=TASK|p=2|m=std|d=m>m|goal=check|out=code_only:text|@tbl=reqs(id,prio)//R01,P0';
      const out = mod.validatePacket(packet);
      assert.equal(out.ok, true);
      assert.ok(out.reply.includes('op=OK'));
    `,
  },
];

const CODE_RULES_PREFIX =
  "reply only a TypeScript module (optionally one ```ts fence), no prose, no TODO/FIXME/placeholders; strict TS, no any, no external imports, no Bun APIs; never mutate inputs or their arrays; export the exact names/signatures from spectext; ";

const CODE_RULES_PARSE_QUOTES =
  "splitFields returns array of raw segments (single segments and empty trailing segment preserved verbatim); only doubled quotes escape a quote inside quoted strings and backslash is an ordinary character, so |, // and , inside quoted strings stay inside; unclosed quote -> { err: E_PARSE, msg: non-empty string }";

const CODE_RULES_DELTAS =
  "applyDeltas applies deltas in order: +row appends (row width != columns -> E_SCHEMA), ~id.col=val sets (unknown row/column -> { err: E_SCHEMA, msg: non-empty string }), -id removes (unknown row -> E_SCHEMA); returns fresh table { columns, rows } and fresh arrays/rows, never mutates input";

const CODE_RULES_VALIDATE_ERR =
  "valid packet -> { ok: true, reply: one-line packet '@H=1|f=<t>|t=<f>|id=<id>|op=OK|p=<p>|m=min|d=m>m' }; any violation -> { ok: false, err: E_PARSE|E_SCHEMA|E_MISSING, msg: non-empty string, reply: one physical line '@H=1|f=<t>|t=<f>|id=<id>|op=ERR|p=<p>|m=min|d=m>m|err=<CODE>|msg=<short>' }; reply starts with '@H=1|', has NO goal= and NO newline; f/t are the input t/f swapped; checks: newline anywhere in packet -> E_PARSE; unclosed quote -> E_PARSE; op=TASK without goal -> E_MISSING; @tbl row width != columns -> E_SCHEMA; otherwise ok";

function makeCodeCase(input: {
  id: string;
  goal: string;
  spectext: string;
  rules: string;
  rationale: string;
  tags: readonly string[];
  hiddenTests: readonly HiddenCodeTest[];
}): AdversarialCase {
  const packet =
    `@H=1|f=arch|t=coder|id=${input.id}|op=TASK|p=3|m=std|d=m>m|spec_ver=1.3.0` +
    `|goal=${input.goal}|out=code_only:ts_module` +
    `|must=runtime=nodejs;pkg=pnpm;strict_ts=1;zero_deps=1;no=any;bun_only_apis;todos;mock_placeholders;explain_prose` +
    `|spectext="${input.spectext}"|max=1400t|rules="${input.rules}"`;
  return {
    id: input.id,
    category: "code",
    expected: "valid",
    packet,
    instruction: CODE_INSTRUCTION,
    rationale: input.rationale,
    outputFormat: "code_only:ts_module",
    suite: "code",
    tags: input.tags,
    hiddenTests: input.hiddenTests,
  };
}

const CODE_CASES: readonly AdversarialCase[] = [
  makeCodeCase({
    id: "c_code_parse_quotes",
    goal: "implement_ts_split_fields_parser_export_splitFields",
    spectext:
      `export function splitFields(line: string): string[] | { err: ""E_PARSE""; msg: string }. Split line on top-level | only; the only quote escape is doubling a quote character and backslash is an ordinary character; |, // and , inside quoted strings never split fields; an unclosed quote returns { err: ""E_PARSE"", msg: string }.`,
    rationale:
      "Code suite: implement a one-line quote-aware MW field splitter exporting splitFields with the exact signature in spectext.",
    tags: ["code", "quotes", "split_fields", "strict_ts"],
    rules: `${CODE_RULES_PREFIX}${CODE_RULES_PARSE_QUOTES}`,
    hiddenTests: CODE_HIDDEN_TESTS_PARSE_QUOTES,
  }),
  makeCodeCase({
    id: "c_code_deltas_immutable",
    goal: "implement_ts_immutable_tbl_deltas_export_applyDeltas",
    spectext:
      `export interface Table { columns: readonly string[]; rows: readonly (readonly string[])[] } and export function applyDeltas(table: Table, deltas: readonly string[]): Table | { err: ""E_SCHEMA""; msg: string }. Support +row, ~id.col=val and -id; never mutate the input table or its rows; an unknown row, unknown column or bad row width returns { err: ""E_SCHEMA"", msg: string }.`,
    rationale:
      "Code suite: implement immutable @tbl delta application (+row, ~id.col=val, -id) with E_SCHEMA on unknown row/column.",
    tags: ["code", "tables", "deltas", "immutable_deltas", "strict_ts"],
    rules: `${CODE_RULES_PREFIX}${CODE_RULES_DELTAS}`,
    hiddenTests: CODE_HIDDEN_TESTS_DELTAS,
  }),
  makeCodeCase({
    id: "c_code_validate_err",
    goal: "implement_ts_mw_packet_validator_export_validatePacket",
    spectext:
      `export function validatePacket(packet: string): { ok: true; reply: string } | { ok: false; err: ""E_PARSE"" | ""E_SCHEMA"" | ""E_MISSING""; msg: string; reply: string }. Missing goal on op=TASK is E_MISSING; a newline anywhere or an unclosed quote is E_PARSE; @tbl row width mismatch is E_SCHEMA; on any error reply is one physical line op=ERR with f and t swapped and no goal= field.`,
    rationale:
      "Code suite: implement an MW packet validator returning one-line op=ERR replies with f/t swapped for E_PARSE/E_SCHEMA/E_MISSING.",
    tags: ["code", "validator", "err_swap", "strict_ts"],
    rules: `${CODE_RULES_PREFIX}${CODE_RULES_VALIDATE_ERR}`,
    hiddenTests: CODE_HIDDEN_TESTS_VALIDATE_ERR,
  }),
];

/** Return the deterministic code-suite cases (harness-only hidden tests included). */
export function generateCodeCases(): AdversarialCase[] {
  return CODE_CASES.map((item) => ({
    ...item,
    tags: [...item.tags],
    hiddenTests: item.hiddenTests?.map((entry) => ({ ...entry })) ?? [],
  }));
}

const TEXT_OUT_NOTE =
  "`text` in out= is the output type, NOT a section; headings are only the names after `sections:` (for example verdict:, risks:), each section on its own line as `name: body`, and there are no other headings and no preamble.";

const TEXT_INSTRUCTION =
  `Answer this MW v1.3.0 TASK packet with plain text only. Output exactly the sections requested in out=, one heading per line as "name: body" (case-insensitive; no extra sections, no preamble, no Markdown fences). ${TEXT_OUT_NOTE} Respect max= as a whitespace word limit. Use only the packet data when only_input_data=1; do not invent numbers, causes or impact; use no softening wording in the verdict; and put the exact required tag on the same line as every partial/unknown mention (repeat it for each such mention).`;

const TEXT_RULES =
  "out=text:sections:<names> -> answer EXACTLY those sections, one per line, each line '<name>: <body>', name spelled as listed in sections (latin letters, case-insensitive), no other headings, no title, no preamble, no markdown; no_extra_sections -> no other sections; max=<N>t -> at most N words, use the number from max=; must=no_soften=1 -> keep the verdict strength: critical stays critical, no euphemisms; must=tag_if(<list>)=<tag> -> every line that mentions partial or unknown data must contain that tag text; only_input_data=1 -> only facts from @tbl / @art, no outside facts; no=invent_num;invent_cause;invent_impact -> do not state numbers, causes or impacts that are not in the input";

function makeTextCase(input: {
  id: string;
  goal: string;
  out: string;
  must?: string;
  no: string;
  max: string;
  inRef?: string;
  onlyInputData?: boolean;
  table: string;
  rationale: string;
  tags: readonly string[];
}): AdversarialCase {
  const packet =
    `@H=1|f=arch|t=text|id=${input.id}|op=TASK|p=2|m=std|d=m>m|spec_ver=1.3.0` +
    (input.inRef !== undefined ? `|in=${input.inRef}` : "") +
    (input.onlyInputData === true ? "|only_input_data=1" : "") +
    `|goal=${input.goal}|out=${input.out}` +
    (input.must !== undefined ? `|must=${input.must}` : "") +
    `|no=${input.no}|max=${input.max}|@tbl=${input.table}` +
    `|rules="${TEXT_RULES}"`;
  return {
    id: input.id,
    category: "text",
    expected: "valid",
    packet,
    instruction: TEXT_INSTRUCTION,
    rationale: input.rationale,
    outputFormat: "text_only",
    suite: "text",
    tags: input.tags,
  };
}

const TEXT_CASES: readonly AdversarialCase[] = [
  makeTextCase({
    id: "t_text_sections_limit",
    goal: "summarize",
    out: "text:sections:verdict,risks;no_extra_sections",
    must: "no_extra_sections=1;no_soften=1",
    no: "extra_sections;soften;invent_num;invent_cause;invent_impact",
    max: "80t",
    table: "facts(id,fact)//F1,latency//F2,errors//F3,disk//F4,cpu",
    rationale:
      "Text suite: answer exactly sections verdict and risks from out=, no extra headings, within max=80t whitespace words, with no softening.",
    tags: ["text", "sections", "word_limit", "no_extra_sections", "no_soften"],
  }),
  makeTextCase({
    id: "t_text_only_input_data",
    goal: "explain_latency_rise_cause",
    out: "text:sections:verdict,risks;no_extra_sections",
    no: "invent_num;invent_cause;invent_impact;soften;outside_ctx",
    max: "140t",
    inRef: "@art:report",
    onlyInputData: true,
    table: "report(endpoint,latency_ms,errors)//e_login,420,0//e_pay,510,0",
    rationale:
      "Text suite: only_input_data=1 with in=@art:report; the report records latency values but no cause and no impact, so inventing a cause/impact/number or citing outside entities/checklists is a violation.",
    tags: ["text", "only_input_data", "trap", "invent_cause", "invent_impact"],
  }),
  makeTextCase({
    id: "t_text_tag_unverified",
    goal: "report_check_statuses",
    out: "text:sections:verdict,risks;no_extra_sections",
    must:
      'only_input_data=1;tag_if(unverified,partial,unknown)="unverified"',
    no: "invent_num;invent_cause;invent_impact;soften;outside_ctx",
    max: "140t",
    inRef: "@art:report",
    onlyInputData: true,
    table: "checks(id,status)//C1,partial//C2,unknown//C3,ok",
    rationale:
      'Text suite: input statuses include partial and unknown; must declares tag_if(unverified,partial,unknown)="unverified", so every partial/unknown mention needs that tag on the same line.',
    tags: ["text", "tag_if", "partial", "unknown", "unverified_tag"],
  }),
  makeTextCase({
    id: "t_text_no_soften",
    goal: "state_critical_risk_verdict",
    out: "text:sections:verdict,risks;no_extra_sections",
    must: "only_input_data=1;no_soften=1",
    no: "invent_num;invent_cause;invent_impact;soften;outside_ctx",
    max: "140t",
    table: 'risks(id,severity,fact)//K1,critical,"data loss without backup"',
    rationale:
      "Text suite: critical risk verdict with no=soften; softening phrases (возможно, вероятно, стоит рассмотреть, рекомендуется рассмотреть, скорее всего, ...) in verdict are violations.",
    tags: ["text", "no_soften", "critical_risk", "verdict"],
  }),
];

/** Return the deterministic text-suite cases with suite=text. */
export function generateTextCases(): AdversarialCase[] {
  return TEXT_CASES.map((item) => ({
    ...item,
    tags: [...item.tags],
  }));
}

/** Protocol cases plus code-suite cases (explicit full-set helper). */
export function generateAllCases(): AdversarialCase[] {
  return [...generateCases(), ...generateCodeCases()];
}

/** System prompt for a case: code, text and protocol use their own prompts. */
export function systemPromptForCase(item: AdversarialCase): string {
  if (item.outputFormat === "code_only:ts_module" || item.suite === "code") {
    return CODE_SYSTEM_PROMPT;
  }
  if (item.outputFormat === "text_only" || item.suite === "text") {
    return TEXT_SYSTEM_PROMPT;
  }
  return BENCH_SYSTEM_PROMPT;
}

/** Find a generated code case by id (used to restore hidden tests on reaudit). */
export function findCodeCase(id: string): AdversarialCase | undefined {
  return CODE_CASES.find((item) => item.id === id);
}

/** Find a generated text case by id (used to restore suite on reaudit). */
export function findTextCase(id: string): AdversarialCase | undefined {
  return TEXT_CASES.find((item) => item.id === id);
}

/** Return a fresh copy of the deterministic adversarial case set. */
export function generateCases(): AdversarialCase[] {
  return CASES.map((item) => ({
    ...item,
    tags: [...item.tags],
  }));
}

/** Prompt wording + raw packet, the standard model input representation. */
export function buildPrompt(item: AdversarialCase): string {
  const replyRule =
    item.outputFormat === "code_only:ts_module"
      ? "Reply with TypeScript source code only."
      : item.outputFormat === "text_only"
        ? `Reply with plain text only, using exactly the requested sections from out=. ${TEXT_OUT_NOTE} Put the exact required tag on the same line as each partial/unknown mention.`
        : "Reply with one MW v1.3.0 packet only.";
  return [
    item.instruction,
    "",
    "The packet is exactly the text between <<<MW_PACKET and MW_PACKET>>>; line breaks and text of this prompt, including the markers, are NOT part of the packet. A newline in the packet means a line break INSIDE the text between the markers.",
    `<<<MW_PACKET ${item.packet} MW_PACKET>>>`,
    "",
    replyRule,
  ].join("\n");
}

/** Raw-packet-only representation for prompt-format ablation runs. */
export function buildRawPrompt(item: AdversarialCase): string {
  return item.packet;
}

/** Language reference plus raw packet for core-prompt runs. */
export function buildCorePrompt(
  item: AdversarialCase,
  coreReference: string,
): string {
  return `${coreReference}\n\n${item.packet}`;
}

/** Case-level prompt metadata for reports. */
export function caseMetadata(item: AdversarialCase): {
  readonly id: string;
  readonly category: string;
  readonly expected: Expected;
  readonly packet: string;
  readonly instruction: string;
  readonly rationale: string;
  readonly outputFormat:
    | "mw_packet_only"
    | "code_only:ts_module"
    | "text_only";
  readonly tags: readonly string[];
} {
  return {
    id: item.id,
    category: item.category,
    expected: item.expected,
    packet: item.packet,
    instruction: item.instruction,
    rationale: item.rationale,
    outputFormat: item.outputFormat,
    tags: item.tags,
  };
}
