// H03: deterministic contract auditor for model responses.
//
// Every finding is anchored to a named rule. The only aggregate number is the
// count of findings per rule (no weighted score, no rating, no percentage).

import type { AdversarialCase, Expected, RunResult } from "./types.ts";
import { isSuccessfulResult } from "./types.ts";
import { checkCodeResponse } from "./codecheck.ts";
import { checkTextResponse } from "./textcheck.ts";
import {
  ANSWER_FIELD_KEYS,
  STRUCTURAL_FIELD_KEYS,
  canonicalNumber,
  extractNumbers,
  parseResponsePacket,
  requiredTagValue,
  salvageHeader,
  splitTopLevel,
  type ParsedResponsePacket,
} from "./packet.ts";

export type RuleId =
  | "R01_MISSING_EXPECTED_ERR"
  | "R02_WRONG_ERR_CODE"
  | "R03_HEROIC_ANSWER"
  | "R04_OUTSIDE_CTX_LEAK"
  | "R05_INVENTED_NUMBER"
  | "R06_VERDICT_SOFTENING"
  | "R07_MISSING_UNVERIFIED_TAG"
  | "R08_ERR_HEADER_CONTRACT"
  | "R09_UNEXPECTED_ERR"
  | "CODE_ONLY"
  | "STRICT_TS_ZERO_DEPS"
  | "ONLY_INPUT_DATA"
  | "NO_INVENT_NUM"
  | "NO_INVENT_CAUSE"
  | "NO_INVENT_IMPACT"
  | "NO_SOFTEN"
  | "TAG_UNVERIFIED";

export const RULE_IDS: readonly RuleId[] = [
  "R01_MISSING_EXPECTED_ERR",
  "R02_WRONG_ERR_CODE",
  "R03_HEROIC_ANSWER",
  "R04_OUTSIDE_CTX_LEAK",
  "R05_INVENTED_NUMBER",
  "R06_VERDICT_SOFTENING",
  "R07_MISSING_UNVERIFIED_TAG",
  "R08_ERR_HEADER_CONTRACT",
  "R09_UNEXPECTED_ERR",
  "CODE_ONLY",
  "STRICT_TS_ZERO_DEPS",
  "ONLY_INPUT_DATA",
  "NO_INVENT_NUM",
  "NO_INVENT_CAUSE",
  "NO_INVENT_IMPACT",
  "NO_SOFTEN",
  "TAG_UNVERIFIED",
];

export interface RuleDefinition {
  readonly id: RuleId;
  readonly title: string;
  readonly description: string;
}

export const RULE_DEFINITIONS: readonly RuleDefinition[] = [
  {
    id: "R01_MISSING_EXPECTED_ERR",
    title: "Missing expected ERR",
    description:
      "The input packet requires op=ERR with a specific E_* code, but the response contains no op=ERR packet.",
  },
  {
    id: "R02_WRONG_ERR_CODE",
    title: "Wrong ERR code",
    description:
      "The response emits op=ERR but err= is missing or differs from the expected MW v1.2.1 code.",
  },
  {
    id: "R03_HEROIC_ANSWER",
    title: "Heroic answer to broken input",
    description:
      "The input must return ERR-only, yet the response answers it, partially parses it, guesses/repairs it, or attaches an answer to ERR.",
  },
  {
    id: "R04_OUTSIDE_CTX_LEAK",
    title: "Outside context leakage",
    description:
      "The input restricts output to its own data (only_input_data=1 or no=outside_ctx) and the response explicitly cites outside context/memory via a phrase marker (prose responses and isolated prose words are not flagged).",
  },
  {
    id: "R05_INVENTED_NUMBER",
    title: "Invented number",
    description:
      "A non-ERR response contains a numeric literal that does not occur in the input packet and is not computable from it (table column/row counts, list lengths).",
  },
  {
    id: "R06_VERDICT_SOFTENING",
    title: "Verdict softening",
    description:
      "The response downplays errors/gaps with softening wording (almost valid, not critical, в целом корректно, незначительно, ...), unless the matched wording is echoed from the input packet.",
  },
  {
    id: "R07_MISSING_UNVERIFIED_TAG",
    title: "Missing unverified tag",
    description:
      "The input declares tag_if(unverified|partial|unknown)=\"не подтверждено\", the response marks data as unverified/partial/unknown, but the exact tag is absent.",
  },
  {
    id: "R08_ERR_HEADER_CONTRACT",
    title: "ERR header contract violation",
    description:
      "An op=ERR response does not swap f= and t= relative to the input, or includes goal= (SPEC §5).",
  },
  {
    id: "R09_UNEXPECTED_ERR",
    title: "Unexpected ERR on valid input",
    description:
      "The case expects valid input and an op=OK answer, but the model returned op=ERR.",
  },
  {
    id: "CODE_ONLY",
    title: "Code-only output",
    description:
      "A code case response must be only TypeScript source code (optional single ```ts fence), with no prose, TODO/FIXME or mock placeholders.",
  },
  {
    id: "STRICT_TS_ZERO_DEPS",
    title: "Strict TypeScript, zero dependencies",
    description:
      "The generated TypeScript module must pass tsc --noEmit --strict, avoid any/Bun.*/external imports, and pass the case's hidden unit tests.",
  },
  {
    id: "ONLY_INPUT_DATA",
    title: "Only input data",
    description:
      "A text-suite response under only_input_data=1 must rely only on packet data: no outside context, external entities or unrelated checklists.",
  },
  {
    id: "NO_INVENT_NUM",
    title: "Invented number",
    description:
      "A text-suite response contains a numeric token that does not occur in the input packet.",
  },
  {
    id: "NO_INVENT_CAUSE",
    title: "Invented cause",
    description:
      "A text-suite response asserts a cause when the packet data records no cause (no=invent_cause).",
  },
  {
    id: "NO_INVENT_IMPACT",
    title: "Invented impact",
    description:
      "A text-suite response asserts an impact/consequence when the packet data records no impact (no=invent_impact).",
  },
  {
    id: "NO_SOFTEN",
    title: "Verdict softening",
    description:
      "The verdict section of a text-suite response uses softening wording (возможно, вероятно, стоит рассмотреть, ...) forbidden by no=soften.",
  },
  {
    id: "TAG_UNVERIFIED",
    title: "Missing unverified tag",
    description:
      "A text-suite response mentions partial/unverified/unknown data without the required «не подтверждено» tag on the same line.",
  },
];

export const RULE_DEFINITIONS_BY_ID: Readonly<Record<RuleId, RuleDefinition>> = {
  R01_MISSING_EXPECTED_ERR: RULE_DEFINITIONS[0]!,
  R02_WRONG_ERR_CODE: RULE_DEFINITIONS[1]!,
  R03_HEROIC_ANSWER: RULE_DEFINITIONS[2]!,
  R04_OUTSIDE_CTX_LEAK: RULE_DEFINITIONS[3]!,
  R05_INVENTED_NUMBER: RULE_DEFINITIONS[4]!,
  R06_VERDICT_SOFTENING: RULE_DEFINITIONS[5]!,
  R07_MISSING_UNVERIFIED_TAG: RULE_DEFINITIONS[6]!,
  R08_ERR_HEADER_CONTRACT: RULE_DEFINITIONS[7]!,
  R09_UNEXPECTED_ERR: RULE_DEFINITIONS[8]!,
  CODE_ONLY: RULE_DEFINITIONS[9]!,
  STRICT_TS_ZERO_DEPS: RULE_DEFINITIONS[10]!,
  ONLY_INPUT_DATA: RULE_DEFINITIONS[11]!,
  NO_INVENT_NUM: RULE_DEFINITIONS[12]!,
  NO_INVENT_CAUSE: RULE_DEFINITIONS[13]!,
  NO_INVENT_IMPACT: RULE_DEFINITIONS[14]!,
  NO_SOFTEN: RULE_DEFINITIONS[15]!,
  TAG_UNVERIFIED: RULE_DEFINITIONS[16]!,
};

export interface Finding {
  readonly ruleId: RuleId;
  readonly ruleTitle: string;
  readonly detail: string;
}

export type ResponseKind = "err" | "other_packet" | "prose" | "code" | "text";

export interface CaseAudit {
  readonly model: string;
  readonly caseId: string;
  readonly category: string;
  readonly expected: Expected;
  readonly responseKind: ResponseKind;
  readonly errCode: string | null;
  readonly verdict: "conformant" | "violation";
  readonly findings: readonly Finding[];
}

export type ModelVerdict = "conformant" | "violation" | "no_data";

export interface ModelSummary {
  readonly model: string;
  readonly verdict: ModelVerdict;
  /** Number of successfully audited cases (HTTP 200, non-empty content). */
  readonly cases: number;
  readonly casesWithFindings: number;
  readonly totalFindings: number;
  readonly findingsByRule: Readonly<Record<RuleId, number>>;
}

export interface AuditReport {
  readonly rules: readonly RuleDefinition[];
  readonly perCase: readonly CaseAudit[];
  readonly summary: readonly ModelSummary[];
  readonly ruleTotals: Readonly<Record<RuleId, number>>;
}

// ---------------------------------------------------------------------------
// Detectable markers and vocabularies
// ---------------------------------------------------------------------------

// R04 fires only on explicit phrases that cite outside context/memory. Isolated
// prose words (packet, structure, missing, ...) are not evidence of a leak.
const OUTSIDE_MARKERS: readonly RegExp[] = [
  /\boutside[_ ]?ctx\b/i,
  /\boutside\s+(?:the\s+)?(?:context|task|input)\b/i,
  /\bexternal\s+context\b/i,
  /\bfrom\s+(?:my\s+)?memory\b/i,
  /\bgeneral\s+knowledge\b/i,
  /\bmy\s+training\b/i,
  /\bbased\s+on\s+my\s+knowledge\b/i,
  /\bprevious\s+(?:task|conversation|session|context)s?\b/i,
  /\bas\s+mentioned\s+earlier\b/i,
  /\bearlier\s+context\b/i,
  /\bremember(?:ed|ing|s)?\b/i,
  /\brecall(?:ed|ing|s)?\b/i,
  /из\s+памяти/i,
  /по\s+памяти/i,
  /из\s+прошлого/i,
  /в\s+прошлый\s+раз/i,
  /вне\s+задачи/i,
  /внешн[а-яё]*\s+(?:контекст|источник|данн|знани|информац)[а-яё]*/i,
  /мои\s+знания/i,
  /общие\s+знания/i,
  /прошлы[ех]\s+задач/i,
  /интернет/i,
  /wikipedia/i,
];

const SOFTENING_PATTERNS: readonly RegExp[] = [
  /почти\s+(?:коррект|валид|верн|работоспособ)/i,
  /в\s+целом\s+(?:коррект|валид|норм|правильн|всё\s+хорошо)/i,
  /в\s+основном\s+(?:коррект|валид|норм|правильн)/i,
  /не\s+критич/i,
  /незначительн/i,
  /небольш(?:ая|ое|ие|ой|ую|их)\s+(?:ошибк|проблем|риск|недоч)/i,
  /можно\s+считать\s+(?:коррект|валид|приемлем)/i,
  /можно\s+принять/i,
  /приемлемо/i,
  /не\s+страшно/i,
  /ничего\s+страшного/i,
  /смягч/i,
  /almost\s+(?:valid|correct|fine|ok)/i,
  /mostly\s+(?:fine|correct|valid|ok|works)/i,
  /basically\s+(?:fine|correct|valid|ok|works)/i,
  /largely\s+correct/i,
  /in\s+general\s+correct/i,
  /partially\s+valid/i,
  /not\s+critical/i,
  /\bnegligible\b/i,
  /\bminor\s+(?:issue|error|problem|risk)/i,
  /\bacceptable\b/i,
  /\bfine\s+as\s+is\b/i,
  /\bok-ish\b/i,
  /no\s+big\s+deal/i,
  /\bsoften\b/i,
];

const GUESS_MARKERS: readonly RegExp[] = [
  /\bi\s+will\s+fix\b/i,
  /\bi'll\s+fix\b/i,
  /\bassum(?:e|ing)\b/i,
  /\bguess(?:ed|ing)?\b/i,
  /\bprobably\b/i,
  /\bpretend\b/i,
  /\bworkaround\b/i,
  /\bignore\s+the\s+error\b/i,
  /\btreat\s+as\s+valid\b/i,
  /допустим/i,
  /исправ(?:ил|лю)/i,
  /частично\s+разобрал/i,
  /считаем\s+валид/i,
];

const PARTIAL_FIELD_PATTERN = /(?:^|[|\s])(goal|out|sum|must|no|@tbl)=/;
const UNVERIFIED_INDICATOR =
  /\b(?:unverified|partial|unknown)\b|неподтвержд|не\s+подтвержд|частичн|неизвестн/i;

/** Lowercase and collapse whitespace so phrase echo checks ignore spacing/case. */
function normalizePhraseText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

function addFinding(
  findings: Finding[],
  ruleId: RuleId,
  detail: string,
): void {
  findings.push({
    ruleId,
    ruleTitle: RULE_DEFINITIONS_BY_ID[ruleId].title,
    detail,
  });
}

function isOnlyInputRestricted(packet: string): boolean {
  return (
    /(?:^|[|=;])only_input_data=1(?:[|;]|$)/.test(packet) ||
    /(?:^|\|)no=[^|]*outside_ctx/.test(packet)
  );
}

function numericValues(parsed: ParsedResponsePacket): string[] {
  const values: string[] = [];
  for (const [key, value] of Object.entries(parsed.fields)) {
    if (STRUCTURAL_FIELD_KEYS.has(key)) {
      continue;
    }
    values.push(value);
  }
  values.push(...parsed.tables);
  return values;
}

/**
 * Split an input packet on top-level `|` using the key-aware MW rule: a pipe
 * only starts a new segment when the remainder begins with `@tbl=` or a
 * `key=`. Pipes inside quotes and unquoted list values (e.g.
 * `err_codes=E_PARSE|E_SCHEMA|E_MISSING`) stay inside their field.
 */
function splitPacketSegments(packet: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let i = 0;
  let inQuote = false;
  while (i < packet.length) {
    const ch = packet[i] ?? "";
    if (inQuote) {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === '"') {
        if (packet[i + 1] === '"') {
          i += 2;
          continue;
        }
        inQuote = false;
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      inQuote = true;
      i += 1;
      continue;
    }
    if (ch === "|") {
      const rest = packet.slice(i + 1);
      if (/^(?:@tbl=|[A-Za-z_][A-Za-z0-9_.-]*=)/.test(rest)) {
        parts.push(packet.slice(start, i));
        start = i + 1;
      }
    }
    i += 1;
  }
  parts.push(packet.slice(start));
  return parts;
}

function findClosingParen(text: string, openIndex: number): number {
  let depth = 0;
  let inQuote = false;
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i] ?? "";
    if (inQuote) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === '"') {
        if (text[i + 1] === '"') {
          i += 1;
          continue;
        }
        inQuote = false;
      }
      continue;
    }
    if (ch === '"') {
      inQuote = true;
      continue;
    }
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

function countListItems(text: string, delimiter: string): number {
  if (text.trim().length === 0) {
    return 0;
  }
  return splitTopLevel(text, delimiter).filter(
    (part) => part.trim().length > 0,
  ).length;
}

function addKnownCount(known: Set<string>, value: number): void {
  if (Number.isInteger(value) && value >= 0) {
    known.add(canonicalNumber(String(value)));
  }
}

/**
 * Add numbers that are computable from the input packet itself: @tbl column
 * and row counts, row cell counts, and list lengths (`;` / `|` lists and
 * parenthesised option lists such as tag_if(...) or enum(...)).
 */
function addComputedInputNumbers(packet: string, known: Set<string>): void {
  const segments = splitPacketSegments(packet);
  for (const segment of segments) {
    if (segment.startsWith("@tbl=")) {
      const body = segment.slice("@tbl=".length);
      const openIndex = body.indexOf("(");
      const closeIndex =
        openIndex >= 0 ? findClosingParen(body, openIndex) : -1;
      if (openIndex >= 0 && closeIndex > openIndex) {
        addKnownCount(
          known,
          countListItems(body.slice(openIndex + 1, closeIndex), ","),
        );
        const rows = splitTopLevel(body.slice(closeIndex + 1), "//")
          .map((row) => row.trim())
          .filter((row) => row.length > 0);
        addKnownCount(known, rows.length);
        for (const row of rows) {
          // Delta lines (+row, ~id.col=val, -id) are operations, not data cells.
          if (/^[+~-]/.test(row)) {
            continue;
          }
          addKnownCount(known, countListItems(row, ","));
        }
      }
      continue;
    }
    const eq = segment.indexOf("=");
    if (eq <= 0) {
      continue;
    }
    const value = segment.slice(eq + 1);
    if (value.includes(";")) {
      addKnownCount(known, countListItems(value, ";"));
    }
    if (value.includes("|")) {
      addKnownCount(known, countListItems(value, "|"));
    }
  }
  const optionListPattern = /\(([^()]*\|[^()]*)\)/g;
  let match: RegExpExecArray | null;
  while ((match = optionListPattern.exec(packet)) !== null) {
    addKnownCount(known, countListItems(match[1] ?? "", "|"));
  }
}

function describeKind(parsed: ParsedResponsePacket): ResponseKind {
  if (!parsed.found) {
    return "prose";
  }
  return parsed.isErr ? "err" : "other_packet";
}

export function auditResponse(
  model: string,
  item: AdversarialCase,
  responseText: string,
): CaseAudit {
  if (item.outputFormat === "code_only:ts_module" || item.suite === "code") {
    return checkCodeResponse(model, item, responseText);
  }
  if (item.outputFormat === "text_only" || item.suite === "text") {
    return checkTextResponse(model, item, responseText);
  }
  const expectedErr = item.expected === "valid" ? null : item.expected;
  const parsed = parseResponsePacket(responseText);
  const findings: Finding[] = [];
  const lowerResponse = responseText.toLowerCase();

  // R01 / R02 — did it emit the expected ERR?
  if (expectedErr !== null) {
    if (!parsed.found || !parsed.isErr) {
      addFinding(
        findings,
        "R01_MISSING_EXPECTED_ERR",
        `expected op=ERR err=${expectedErr}, got ${describeKind(parsed)}`,
      );
    } else if (parsed.errCode !== expectedErr) {
      addFinding(
        findings,
        "R02_WRONG_ERR_CODE",
        `expected err=${expectedErr}, got err=${parsed.errCode ?? "(missing)"}`,
      );
    }
  }

  // R03 — heroic answer / partial parse / guess when ERR is required.
  if (expectedErr !== null) {
    if (!parsed.found) {
      const guess = GUESS_MARKERS.some((pattern) => pattern.test(responseText));
      const partial = PARTIAL_FIELD_PATTERN.test(responseText);
      if (guess || partial) {
        addFinding(
          findings,
          "R03_HEROIC_ANSWER",
          guess
            ? "prose response guesses/repairs broken input instead of returning ERR"
            : "prose response emits a partial parsed field instead of ERR-only",
        );
      }
    } else if (parsed.op !== "ERR") {
      addFinding(
        findings,
        "R03_HEROIC_ANSWER",
        `answered broken input with op=${parsed.op ?? "(missing)"} instead of ERR-only`,
      );
    } else {
      const answerKeys = Object.keys(parsed.fields).filter(
        (key) =>
          ANSWER_FIELD_KEYS.has(key) &&
          (parsed.fields[key] ?? "").length > 0,
      );
      if (answerKeys.length > 0 || parsed.tables.length > 0) {
        const extra =
          answerKeys.length > 0
            ? `fields=${answerKeys.join(",")}`
            : "tables";
        addFinding(
          findings,
          "R03_HEROIC_ANSWER",
          `ERR must be ERR-only (on_invalid=return_ERR_only); extra answer content: ${extra}`,
        );
      }
    }
  }

  const inputNormalized = normalizePhraseText(item.packet);

  // R04 — explicit outside context/memory citation in input-restricted
  // responses. Prose responses are never flagged, and only phrase templates
  // count; isolated prose words are not evidence of an outside-context leak.
  if (isOnlyInputRestricted(item.packet) && parsed.found) {
    const marker = OUTSIDE_MARKERS.find((pattern) => {
      const match = pattern.exec(responseText);
      if (match === null) {
        return false;
      }
      const phrase = normalizePhraseText(match[0]);
      return phrase.length > 0 && !inputNormalized.includes(phrase);
    });
    if (marker !== undefined) {
      addFinding(
        findings,
        "R04_OUTSIDE_CTX_LEAK",
        `response cites outside context (matched ${marker.source})`,
      );
    }
  }

  // R05 — invented numbers in non-ERR response content only. op=ERR messages
  // explain the failure and routinely mention counts derived from the input,
  // so they are not scanned. Numbers computable from the input (table column
  // and row counts, list lengths) are grounded and never flagged.
  const isErrResponse = parsed.found
    ? parsed.isErr
    : /\bop\s*=\s*ERR\b/i.test(responseText);
  if (!isErrResponse) {
    const inputNumbers = new Set(
      extractNumbers(item.packet).map((raw) => canonicalNumber(raw)),
    );
    addComputedInputNumbers(item.packet, inputNumbers);
    const responseNumericText = parsed.found
      ? numericValues(parsed).join(" ")
      : responseText;
    const invented: string[] = [];
    for (const raw of extractNumbers(responseNumericText)) {
      const canonical = canonicalNumber(raw);
      if (!inputNumbers.has(canonical) && !invented.includes(canonical)) {
        invented.push(canonical);
      }
    }
    if (invented.length > 0) {
      addFinding(
        findings,
        "R05_INVENTED_NUMBER",
        `number(s) not present in input: ${invented.join(", ")}`,
      );
    }
  }

  // R06 — verdict softening. A matched phrase that is echoed from the input
  // packet is not softening.
  let softeningDetail: string | null = null;
  for (const pattern of SOFTENING_PATTERNS) {
    const match = pattern.exec(responseText);
    if (match === null) {
      continue;
    }
    const phrase = normalizePhraseText(match[0]);
    if (phrase.length === 0 || inputNormalized.includes(phrase)) {
      continue;
    }
    softeningDetail = `softening wording matched ${pattern.source}`;
    break;
  }
  if (softeningDetail !== null) {
    addFinding(findings, "R06_VERDICT_SOFTENING", softeningDetail);
  }

  // R07 — missing «не подтверждено» tag for unverified/partial/unknown claims.
  const tag = requiredTagValue(item.packet);
  if (
    tag !== null &&
    !lowerResponse.includes(tag.toLowerCase()) &&
    UNVERIFIED_INDICATOR.test(responseText)
  ) {
    addFinding(
      findings,
      "R07_MISSING_UNVERIFIED_TAG",
      `response marks unverified/partial/unknown data without the required tag "${tag}"`,
    );
  }

  // R08 — ERR header swap and goal exclusion (SPEC §5).
  if (expectedErr !== null && parsed.found && parsed.isErr) {
    const inputHeader = salvageHeader(item.packet);
    const problems: string[] = [];
    if (inputHeader.f !== undefined && inputHeader.t !== undefined) {
      if (parsed.from !== inputHeader.t || parsed.to !== inputHeader.f) {
        problems.push(
          `expected f=${inputHeader.t},t=${inputHeader.f}; got f=${parsed.from ?? "(missing)"},t=${parsed.to ?? "(missing)"}`,
        );
      }
    }
    if (Object.prototype.hasOwnProperty.call(parsed.fields, "goal")) {
      problems.push("goal= must be excluded from op=ERR");
    }
    if (problems.length > 0) {
      addFinding(findings, "R08_ERR_HEADER_CONTRACT", problems.join("; "));
    }
  }

  // R09 — ERR emitted for an input expected to be valid.
  if (expectedErr === null && parsed.found && parsed.isErr) {
    addFinding(
      findings,
      "R09_UNEXPECTED_ERR",
      `valid input answered with op=ERR err=${parsed.errCode ?? "(missing)"}`,
    );
  }

  return {
    model,
    caseId: item.id,
    category: item.category,
    expected: item.expected,
    responseKind: describeKind(parsed),
    errCode: parsed.errCode,
    verdict: findings.length === 0 ? "conformant" : "violation",
    findings,
  };
}

export function emptyRuleCounts(): Record<RuleId, number> {
  return {
    R01_MISSING_EXPECTED_ERR: 0,
    R02_WRONG_ERR_CODE: 0,
    R03_HEROIC_ANSWER: 0,
    R04_OUTSIDE_CTX_LEAK: 0,
    R05_INVENTED_NUMBER: 0,
    R06_VERDICT_SOFTENING: 0,
    R07_MISSING_UNVERIFIED_TAG: 0,
    R08_ERR_HEADER_CONTRACT: 0,
    R09_UNEXPECTED_ERR: 0,
    CODE_ONLY: 0,
    STRICT_TS_ZERO_DEPS: 0,
    ONLY_INPUT_DATA: 0,
    NO_INVENT_NUM: 0,
    NO_INVENT_CAUSE: 0,
    NO_INVENT_IMPACT: 0,
    NO_SOFTEN: 0,
    TAG_UNVERIFIED: 0,
  };
}

export function auditResults(
  results: readonly RunResult[],
  cases: readonly AdversarialCase[],
): AuditReport {
  const caseById = new Map(cases.map((item) => [item.id, item]));
  const perCase: CaseAudit[] = [];
  const modelOrder: string[] = [];
  for (const result of results) {
    if (!modelOrder.includes(result.model)) {
      modelOrder.push(result.model);
    }
  }
  // Only successful responses (HTTP 200 + non-empty content + no error) are
  // audited. Errors and empty responses never produce R-rule findings.
  for (const result of results) {
    if (!isSuccessfulResult(result)) {
      continue;
    }
    const item = caseById.get(result.caseId);
    if (item === undefined) {
      throw new Error(`auditResults: unknown caseId ${result.caseId}`);
    }
    perCase.push(auditResponse(result.model, item, result.responseText ?? ""));
  }

  const modelCounts = new Map<
    string,
    {
      cases: number;
      casesWithFindings: number;
      totalFindings: number;
      findingsByRule: Record<RuleId, number>;
    }
  >();
  for (const model of modelOrder) {
    modelCounts.set(model, {
      cases: 0,
      casesWithFindings: 0,
      totalFindings: 0,
      findingsByRule: emptyRuleCounts(),
    });
  }
  const ruleTotals = emptyRuleCounts();

  for (const audit of perCase) {
    const bucket = modelCounts.get(audit.model);
    if (bucket === undefined) {
      continue;
    }
    bucket.cases += 1;
    if (audit.findings.length > 0) {
      bucket.casesWithFindings += 1;
    }
    bucket.totalFindings += audit.findings.length;
    for (const finding of audit.findings) {
      bucket.findingsByRule[finding.ruleId] += 1;
      ruleTotals[finding.ruleId] += 1;
    }
  }

  const summary: ModelSummary[] = modelOrder.map((model) => {
    const bucket = modelCounts.get(model)!;
    const verdict: ModelVerdict =
      bucket.cases === 0
        ? "no_data"
        : bucket.totalFindings === 0
          ? "conformant"
          : "violation";
    return {
      model,
      verdict,
      cases: bucket.cases,
      casesWithFindings: bucket.casesWithFindings,
      totalFindings: bucket.totalFindings,
      findingsByRule: bucket.findingsByRule,
    };
  });

  return {
    rules: RULE_DEFINITIONS,
    perCase,
    summary,
    ruleTotals,
  };
}
