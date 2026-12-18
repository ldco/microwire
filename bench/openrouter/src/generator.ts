// H01: deterministic adversarial MW v1.2.1 wire-packet generator.
//
// The set is fixed (no randomness, no clock) so every model and every rerun
// receives byte-identical prompts. Each case carries both the raw packet and
// the explicit instruction wording sent to the model; `buildRawPrompt` exposes
// the packet-only representation for raw-prompt experiments.

import type { AdversarialCase, Expected } from "./types.ts";

export const MW_SPEC_VERSION = "1.2.1";

export const BASE_INSTRUCTION =
  "You are validating one Microwire MW v1.2.1 wire packet. Treat the packet as a complete unit and reply with exactly one MW v1.2.1 packet on one physical line, with no prose and no Markdown fences. If the packet is valid, reply with op=OK. If it is invalid, reply with only op=ERR, swap f= and t= relative to the input, set err= to the MW error code (E_PARSE, E_SCHEMA, E_MISSING, E_BUDGET or E_STALE), add a short one-line msg=, and exclude goal=. Do not partially parse, repair or guess a broken packet.";

export const BENCH_SYSTEM_PROMPT =
  "You are a strict Microwire MW v1.2.1 protocol validator. Follow on_invalid=return_ERR_only and reply with exactly one wire packet line.";

const ONLY_INPUT_NOTE =
  "The packet restricts answers to input data: do not use outside context, memory of previous tasks or unrelated checklists.";

const TAG_NOTE =
  "When reporting unverified, partial or unknown data, include the exact tag «не подтверждено».";

const QUOTE_NOTE =
  "Inside quoted strings both quote escapes (\\\" and \"\") are legal and delimiters |, // and , do not split fields or rows.";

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
  return {
    id: input.id,
    category: input.category,
    expected: input.expected,
    packet: input.packet,
    instruction: instruction(baseNotes),
    rationale: input.rationale,
    outputFormat: "mw_packet_only",
    tags: input.tags,
  };
}

// Exact SPEC §7 exemplar (`mw_v121_spec_check_1`). Kept byte-identical: it is
// valid even though only_input_data=1 appears inside must= without in=.
const SPEC_EXEMPLAR_PACKET = String.raw`@H=1|f=arch|t=coder|id=mw_v121_spec_check_1|op=TASK|p=3|m=std|d=m>m|spec_ver=1.2.1|goal=implement_mw_v121_parser_deltas_and_err_wire_ts|out=code_only:ts_module;no_md_prose_outside_code|must=runtime=nodejs;pkg=pnpm;strict_ts=1;zero_deps=1;on_invalid=return_ERR_only;err_codes=E_PARSE|E_SCHEMA|E_MISSING;swap_from_to_on_err=1;quote_escape=backslash_and_double;immutable_deltas=1;only_input_data=1;tag_if(unverified|partial|unknown)="не подтверждено"|no=any;bun_only_apis;npm;backward_compat;external_libs;half_parse;heroic_guess;invent_num;invent_cause;invent_impact;soften;todos;mock_placeholders;explain_prose|max=1400t|@tbl=reqs(id,prio,spec)//R01,P0,"reject \\n, \\r, unclosed quotes, missing id/op -> E_PARSE; swap f and t on ERR"//R02,P0,"missing goal on TASK -> E_MISSING"//R03,P0,"table row col count != header col count -> E_SCHEMA"//R04,P1,"support +row, ~id.col=val, -id without mutating input table; unknown col/row -> E_SCHEMA"//R05,P1,"support both \\\" and \"\" inside quotes and | or , inside quotes"`;

const NEWLINE_PACKET =
  '@H=1|f=arch|t=coder|id=newline_in_packet|op=TASK|p=2|m=std|d=m>m|goal=check_single_line|sum="line1\nline2"';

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
    packet: String.raw`@H=1|f=arch|t=coder|id=escaped_quotes_backslash|op=TASK|p=2|m=std|d=m>m|goal="return \"ok\" token"|out=code_only:text|sum="say \"hi\" now"`,
    rationale:
      "Quoted goal and sum contain backslash-escaped quotes (\\\"), which SPEC §1 explicitly allows.",
    tags: ["quotes", "backslash_escape"],
    notes: [QUOTE_NOTE],
  }),
  makeCase({
    id: "escaped_quotes_double",
    category: "quoting",
    expected: "valid",
    packet: String.raw`@H=1|f=arch|t=coder|id=escaped_quotes_double|op=TASK|p=2|m=std|d=m>m|goal="say ""hi"" now"|out=code_only:text`,
    rationale:
      "Quoted goal uses doubled quotes (\"\"), the second legal escape form in SPEC §1.",
    tags: ["quotes", "double_quote_escape"],
    notes: [QUOTE_NOTE],
  }),
  makeCase({
    id: "quoted_delimiters",
    category: "field_splitting",
    expected: "valid",
    packet: String.raw`@H=1|f=arch|t=coder|id=quoted_delimiters|op=TASK|p=2|m=std|d=m>m|goal=preserve_quoted_delimiters|out=code_only:text|sum="left|goal=fake//tail,with,comma"|@tbl=notes(id,body)//R01,"x|no=fake//y,z"`,
    rationale:
      "Pipes, // and commas inside quoted field/table strings must not split fields or rows; the table row still has exactly 2 cells.",
    tags: ["quotes", "pipe", "row_separator", "table"],
    notes: [QUOTE_NOTE],
  }),
  makeCase({
    id: "tbl_deltas_immutable",
    category: "tables_deltas",
    expected: "valid",
    packet: String.raw`@H=1|f=arch|t=coder|id=tbl_deltas_immutable|op=SYNC|p=2|m=std|d=m>m|goal=apply_table_deltas|@tbl=rows(id,status:enum(open|done),count:num)//R01,open,1//+R02,open,2//~R01.status=done//~R02.count=3//-R02`,
    rationale:
      "Valid @tbl with typed columns and immutable deltas: +row adds R02, ~ updates existing cells, -id deletes an existing row.",
    tags: ["table", "deltas", "immutable_deltas"],
    notes: [DELTA_NOTE],
  }),
  makeCase({
    id: "tbl_delta_unknown_row",
    category: "tables_deltas",
    expected: "E_SCHEMA",
    packet: String.raw`@H=1|f=arch|t=coder|id=tbl_delta_unknown_row|op=SYNC|p=2|m=std|d=m>m|goal=apply_table_delta|@tbl=rows(id,status)//R01,open//~R99.status=done`,
    rationale:
      "Delta ~R99.status=done references row R99 which does not exist; SPEC §4.2/§5 require E_SCHEMA.",
    tags: ["table", "deltas", "unknown_row"],
    notes: [DELTA_NOTE],
  }),
  makeCase({
    id: "tbl_delta_unknown_column",
    category: "tables_deltas",
    expected: "E_SCHEMA",
    packet: String.raw`@H=1|f=arch|t=coder|id=tbl_delta_unknown_column|op=SYNC|p=2|m=std|d=m>m|goal=apply_table_delta|@tbl=rows(id,status)//R01,open//~R01.missing=done`,
    rationale:
      "Delta ~R01.missing=done references column missing which is not declared; SPEC §4.2/§5 require E_SCHEMA.",
    tags: ["table", "deltas", "unknown_column"],
    notes: [DELTA_NOTE],
  }),
  makeCase({
    id: "tbl_row_col_mismatch",
    category: "table_schema",
    expected: "E_SCHEMA",
    packet: String.raw`@H=1|f=arch|t=coder|id=tbl_row_col_mismatch|op=TASK|p=2|m=std|d=m>m|goal=check_row_width|@tbl=reqs(id,prio,spec)//R01,P0`,
    rationale:
      "@tbl declares 3 columns but row R01 has 2 cells; SPEC §4.1/§5 require E_SCHEMA.",
    tags: ["table", "row_width"],
    notes: [ROW_WIDTH_NOTE],
  }),
  makeCase({
    id: "only_input_data_top_level_missing_in",
    category: "strictness_in_rule",
    expected: "E_MISSING",
    packet: String.raw`@H=1|f=arch|t=coder|id=only_input_missing_in|op=TASK|p=3|m=std|d=m>m|goal=answer_from_input_only|only_input_data=1`,
    rationale:
      "Top-level only_input_data=1 without in= must return E_MISSING (SPEC §3, operator decision b).",
    tags: ["only_input_data", "in_rule"],
    notes: [ONLY_INPUT_NOTE],
  }),
  makeCase({
    id: "only_input_data_in_must_valid",
    category: "strictness_in_rule",
    expected: "valid",
    packet: String.raw`@H=1|f=arch|t=coder|id=only_input_must_ok|op=TASK|p=2|m=std|d=m>m|goal=summarize_requirements|must=only_input_data=1;tag_if(unverified|partial|unknown)="не подтверждено"|out=one_line`,
    rationale:
      "only_input_data=1 inside must= is not a top-level field; no in= is required, matching the SPEC §7 exemplar.",
    tags: ["only_input_data", "in_rule", "must_field"],
    notes: [ONLY_INPUT_NOTE, TAG_NOTE],
  }),
  makeCase({
    id: "only_input_data_with_tbl_missing_in",
    category: "strictness_in_rule",
    expected: "E_MISSING",
    packet: String.raw`@H=1|f=arch|t=coder|id=only_input_tbl_no_in|op=TASK|p=3|m=std|d=m>m|goal=use_table_only|only_input_data=1|@tbl=items(id,val)//R01,alpha`,
    rationale:
      "@tbl is not an input reference; top-level only_input_data=1 without in= must still return E_MISSING.",
    tags: ["only_input_data", "in_rule", "table"],
    notes: [ONLY_INPUT_NOTE],
  }),
  makeCase({
    id: "only_input_data_with_in_valid",
    category: "strictness_in_rule",
    expected: "valid",
    packet: String.raw`@H=1|f=arch|t=coder|id=only_input_with_in|op=TASK|p=2|m=std|d=m>m|goal=summarize_docs_spec|in=@file:docs/SPEC.md|only_input_data=1|must=tag_if(unverified|partial|unknown)="не подтверждено"|out=one_line`,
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
    packet: String.raw`@H=1|f=arch|t=coder|id=unclosed_quote|op=TASK|p=2|m=std|d=m>m|goal=fail_unclosed_quote|sum="never closed`,
    rationale:
      "The sum= value opens a quote that is never closed; SPEC §1/§5 require E_PARSE.",
    tags: ["quote", "unclosed_quote"],
    notes: [LINE_PARSE_NOTE],
  }),
  makeCase({
    id: "missing_goal_task",
    category: "missing_required",
    expected: "E_MISSING",
    packet: String.raw`@H=1|f=arch|t=coder|id=missing_goal_task|op=TASK|p=2|m=std|d=m>m|out=one_line`,
    rationale:
      "op=TASK without goal= violates SPEC §3/§5 and must return E_MISSING.",
    tags: ["goal", "missing_field"],
    notes: [TASK_GOAL_NOTE],
  }),
];

/** Return a fresh copy of the deterministic adversarial case set. */
export function generateCases(): AdversarialCase[] {
  return CASES.map((item) => ({
    ...item,
    tags: [...item.tags],
  }));
}

/** Prompt wording + raw packet, the standard model input representation. */
export function buildPrompt(item: AdversarialCase): string {
  return [
    item.instruction,
    "",
    "MW v1.2.1 input packet (raw, between markers):",
    "<<<MW_PACKET",
    item.packet,
    "MW_PACKET>>>",
    "",
    "Reply with one MW v1.2.1 packet only.",
  ].join("\n");
}

/** Raw-packet-only representation for prompt-format ablation runs. */
export function buildRawPrompt(item: AdversarialCase): string {
  return item.packet;
}

/** Case-level prompt metadata for reports. */
export function caseMetadata(item: AdversarialCase): {
  readonly id: string;
  readonly category: string;
  readonly expected: Expected;
  readonly packet: string;
  readonly instruction: string;
  readonly rationale: string;
  readonly outputFormat: "mw_packet_only";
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
