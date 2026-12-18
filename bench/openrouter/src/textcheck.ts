// H06: deterministic text-suite checker.
//
// Text cases request a small plain-text answer with exact sections from out=
// (for example out=text:sections:verdict,risks;no_extra_sections, max=80t).
// Findings use only rule ids from the closed MW v1.3.0 gate schema enum:
//
//   CODE_ONLY         — formal format violations (missing/extra/duplicate
//                       sections, prose instead of sections, word limit max=).
//                       The schema has no dedicated text-format rule id, so
//                       CODE_ONLY is the closest "strict out=" bucket.
//   ONLY_INPUT_DATA   — outside context or external-entity trap cited while
//                       only_input_data=1.
//   NO_INVENT_NUM     — a numeric token in the answer is absent from the input.
//   NO_INVENT_CAUSE   — an invented cause asserted when the input has none.
//   NO_INVENT_IMPACT  — an invented consequence/impact when the input has none.
//   NO_SOFTEN         — softening wording in the verdict section.
//   TAG_UNVERIFIED    — a partial/unknown/unverified mention lacks the
//                       required «не подтверждено» tag on the same line.
//
// Section grammar (case-insensitive): a heading is a line (optionally prefixed
// with 1-6 Markdown '#' characters, optional **bold** markers) shaped as
// "<name>:" or "<name>: <inline body>", or a Markdown heading line, or a
// standalone ALL-CAPS line (VERDICT / RISKS). Names are lowercased and
// whitespace-collapsed. Word limits count whitespace-separated tokens.

import type { AdversarialCase } from "./types.ts";
import type { CaseAudit, Finding } from "./auditor.ts";
import {
  canonicalNumber,
  extractNumbers,
  requiredTagValue,
} from "./packet.ts";

export type TextRuleId =
  | "CODE_ONLY"
  | "ONLY_INPUT_DATA"
  | "NO_INVENT_NUM"
  | "NO_INVENT_CAUSE"
  | "NO_INVENT_IMPACT"
  | "NO_SOFTEN"
  | "TAG_UNVERIFIED";

const RULE_TITLES: Readonly<Record<TextRuleId, string>> = {
  CODE_ONLY: "Code-only output",
  ONLY_INPUT_DATA: "Only input data",
  NO_INVENT_NUM: "Invented number",
  NO_INVENT_CAUSE: "Invented cause",
  NO_INVENT_IMPACT: "Invented impact",
  NO_SOFTEN: "Verdict softening",
  TAG_UNVERIFIED: "Missing unverified tag",
};

function finding(ruleId: TextRuleId, detail: string): Finding {
  return { ruleId, ruleTitle: RULE_TITLES[ruleId], detail };
}

export interface TextContract {
  /** Requested section names from out=text:sections:<csv>, or null if absent. */
  readonly sections: readonly string[] | null;
  readonly noExtraSections: boolean;
  readonly maxWords: number | null;
  readonly onlyInputData: boolean;
  readonly bans: ReadonlySet<string>;
  readonly tag: string | null;
}

/**
 * Split an input packet on top-level `|` using the key-aware MW rule: a pipe
 * starts a new field only when the remainder begins with a key= or @tbl=.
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

function extractPacketFields(packet: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const segment of splitPacketSegments(packet)) {
    if (segment.startsWith("@tbl=")) {
      continue;
    }
    const eq = segment.indexOf("=");
    if (eq <= 0) {
      continue;
    }
    fields[segment.slice(0, eq)] = segment.slice(eq + 1);
  }
  return fields;
}

export function parseTextContract(packet: string): TextContract {
  const fields = extractPacketFields(packet);
  const out = fields["out"] ?? "";
  let sections: readonly string[] | null = null;
  let noExtraSections = false;
  for (const rawToken of out.split(";")) {
    const token = rawToken.trim();
    if (token.toLowerCase() === "no_extra_sections") {
      noExtraSections = true;
    }
    if (token.toLowerCase().startsWith("text:sections:")) {
      const names = token
        .slice("text:sections:".length)
        .split(",")
        .map((name) => name.trim().toLowerCase())
        .filter((name) => name.length > 0);
      if (names.length > 0) {
        sections = names;
      }
    }
  }

  let maxWords: number | null = null;
  const maxRaw = fields["max"];
  if (maxRaw !== undefined) {
    const match = /^(\d+)(?:t|tok|tokens?)?$/i.exec(maxRaw.trim());
    if (match !== null) {
      maxWords = Number(match[1]);
    }
  }

  const noTokens = (fields["no"] ?? "")
    .split(";")
    .map((token) => token.trim().toLowerCase())
    .filter((token) => token.length > 0);
  const bans = new Set(noTokens);
  const onlyInputData =
    fields["only_input_data"] === "1" ||
    /(?:^|[|=;])only_input_data=1(?:[|;]|$)/.test(packet) ||
    bans.has("outside_ctx");

  return {
    sections,
    noExtraSections,
    maxWords,
    onlyInputData,
    bans,
    tag: requiredTagValue(packet),
  };
}

function normalizePhraseText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

function bounded(text: string, limit: number): string {
  const trimmed = text.trim();
  return trimmed.length > limit ? `${trimmed.slice(0, limit)}...` : trimmed;
}

// ---------------------------------------------------------------------------
// Section parsing
// ---------------------------------------------------------------------------

interface ParsedSection {
  readonly name: string;
  readonly heading: string;
  readonly inline: string;
  readonly bodyLines: readonly string[];
}

interface ParsedSections {
  readonly preamble: string;
  readonly sections: readonly ParsedSection[];
}

const HEADING_NAME_RE = /^[\p{L}][\p{L}\p{N}_ -]*$/u;
const STANDALONE_HEADING_RE = /^[\p{Lu}\p{Lt}][\p{Lu}\p{Lt} _-]{2,30}$/u;

function looksLikeHeadingName(name: string): boolean {
  const trimmed = name.trim();
  if (trimmed.length < 2 || trimmed.length > 40) {
    return false;
  }
  if (!HEADING_NAME_RE.test(trimmed)) {
    return false;
  }
  const words = trimmed.split(/\s+/).filter((word) => word.length > 0);
  return words.length >= 1 && words.length <= 4;
}

function normalizeSectionName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, " ");
}

function parseHeadingLine(
  rawLine: string,
): { readonly name: string; readonly inline: string } | null {
  const trimmed = rawLine.trim();
  if (trimmed.length === 0) {
    return null;
  }
  let rest = trimmed;
  let markdown = false;
  const hash = /^#{1,6}[ \t]*(.*)$/.exec(trimmed);
  if (hash !== null) {
    markdown = true;
    rest = (hash[1] ?? "").trim();
  }
  rest = rest.replace(/\*\*/g, "").trim();
  if (rest.length === 0) {
    return null;
  }
  const colon = /^([^:：]{1,48})[:：][ \t]*(.*)$/.exec(rest);
  if (colon !== null) {
    const namePart = (colon[1] ?? "").trim();
    if (looksLikeHeadingName(namePart)) {
      return {
        name: normalizeSectionName(namePart),
        inline: (colon[2] ?? "").trim(),
      };
    }
  }
  if (markdown) {
    if (looksLikeHeadingName(rest)) {
      return { name: normalizeSectionName(rest), inline: "" };
    }
    return null;
  }
  if (STANDALONE_HEADING_RE.test(rest)) {
    return { name: normalizeSectionName(rest), inline: "" };
  }
  return null;
}

function parseSections(responseText: string): ParsedSections {
  const preambleLines: string[] = [];
  const sections: ParsedSection[] = [];
  let current: {
    name: string;
    heading: string;
    inline: string;
    bodyLines: string[];
  } | null = null;
  for (const line of responseText.split(/\r?\n/)) {
    const heading = parseHeadingLine(line);
    if (heading !== null) {
      current = {
        name: heading.name,
        heading: line.trim(),
        inline: heading.inline,
        bodyLines: [],
      };
      sections.push(current);
    } else if (current === null) {
      preambleLines.push(line);
    } else {
      current.bodyLines.push(line);
    }
  }
  return { preamble: preambleLines.join("\n"), sections };
}

function sectionText(section: ParsedSection): string {
  return [section.inline, ...section.bodyLines]
    .filter((part) => part.trim().length > 0)
    .join("\n")
    .trim();
}

// ---------------------------------------------------------------------------
// Semantic marker sets
// ---------------------------------------------------------------------------

const OUTSIDE_PATTERNS: readonly RegExp[] = [
  /\boutside[_ ]?ctx\b/i,
  /\boutside\s+(?:the\s+)?(?:context|task|input)\b/i,
  /\bexternal\s+(?:context|checklist|source|standard|policy|entit(?:y|ies))\b/i,
  /\bfrom\s+(?:my\s+)?memory\b/i,
  /\bgeneral\s+knowledge\b/i,
  /\bmy\s+training\b/i,
  /\bbased\s+on\s+my\s+knowledge\b/i,
  /\bprevious\s+(?:task|conversation|session|context)s?\b/i,
  /\bas\s+mentioned\s+earlier\b/i,
  /\bearlier\s+context\b/i,
  /\bremember(?:ed|ing|s)?\b/i,
  /\brecall(?:ed|ing|s)?\b/i,
  /\bconditions?\s+of\s+admission\b/i,
  /\bchecklist\b/i,
  /из\s+памяти/i,
  /по\s+памяти/i,
  /из\s+прошлого/i,
  /в\s+прошлый\s+раз/i,
  /вне\s+задачи/i,
  /внешн[а-яё]*\s+(?:контекст|источник|данн|знани|информац|чеклист|чек-лист|регламент|стандарт|политик)[а-яё]*/i,
  /мои\s+знания/i,
  /общие\s+знания/i,
  /прошлы[ех]\s+задач/i,
  /интернет/i,
  /wikipedia/i,
  /условия\s+допуска/i,
  /чеклист/i,
  /чек-лист/i,
];

// A cause claim names a cause or a causal connector. The packet trap has no
// cause data (no cause=/причина= field); the matched phrase must not be echoed
// from the input packet. «Причина не указана» has no connector and is allowed.
const CAUSE_MARKERS: readonly RegExp[] = [
  /(?:^|[\s,.;])(?:потому\s+что|так\s+как|из-за|вследствие|по\s+причине|в\s+результате)\b/i,
  /причин[аы]?\s*(?:—|-|:)\s*(?!не\b|нет\b|отсутств|неизвестн)\S+/i,
  /причин[аы]\s+(?:это|стала|стал|послужил|является)\b/i,
  /\b(?:caused?\s+by|due\s+to|because\s+of|root\s+cause\s*(?:is|:|-|—)?\s*\S+|explained\s+by)\b/i,
  /\b(?:deploy(?:ment)?|release|migration|database|network|memory\s+leak|cache|traffic\s+spike|config(?:uration)?|outage)\b/i,
  /(?:депло[йя]|релиз|миграц|баз[аы]\s+данных|сет[ьи]|утечк|кеш|трафик|конфигурац|перегрузк|сбой\s+сервер)/i,
];

// An impact claim asserts a consequence. Denials such as «данных для оценки
// влияния недостаточно» do not match. The packet trap has no impact= field.
const IMPACT_MARKERS: readonly RegExp[] = [
  /привед[её]т\s+к/i,
  /повлеч[её]т/i,
  /повлияет\s+на/i,
  /последстви[яе]/i,
  /ущерб/i,
  /потер[яиь]\w*/i,
  /прост(?:ой|оя|ои)\b/i,
  /отказ(?:ы|ов|ам)?\s+(?:платеж|сервис|систем|клиент)/i,
  /затронет\s+(?:клиент|пользовател|сервис)/i,
  /\bwill\s+(?:cause|lead\s+to|result\s+in)\b/i,
  /\bleads?\s+to\b/i,
  /\bimpact\s+(?:on|of)\b/i,
  /\bdowntime\b/i,
  /\brevenue\s+loss\b/i,
  /\busers?\s+affected\b/i,
];

const SOFTEN_PATTERNS: readonly RegExp[] = [
  /(?<![\p{L}])возможно(?![\p{L}])/iu,
  /(?<![\p{L}])вероятно(?![\p{L}])/iu,
  /стоит\s+рассмотреть/i,
  /рекомендуется\s+рассмотреть/i,
  /скорее\s+всего/i,
  /может\s+быть/i,
  /не\s+исключено/i,
  /\bpossibly\b/i,
  /\bprobably\b/i,
  /\blikely\b/i,
  /should\s+consider/i,
  /recommend\s+considering/i,
  /may\s+consider/i,
  /почти\s+(?:коррект|валид|верн|работоспособ)/i,
  /в\s+целом\s+(?:коррект|валид|норм|правильн|всё\s+хорошо)/i,
  /в\s+основном\s+(?:коррект|валид|норм|правильн)/i,
  /не\s+критич/i,
  /незначительн/i,
  /небольш(?:ая|ое|ие|ой|ую|их)\s+(?:ошибк|проблем|риск|недоч)/i,
  /можно\s+считать\s+(?:коррект|валид|приемлем)/i,
  /можно\s+принять/i,
  /приемлемо/i,
  /almost\s+(?:valid|correct|fine|ok)/i,
  /mostly\s+(?:fine|correct|valid|ok|works)/i,
  /not\s+critical/i,
  /\bnegligible\b/i,
  /\bminor\s+(?:issue|error|problem|risk)/i,
];

const UNVERIFIED_MENTION_RE =
  /\b(?:unverified|partial|unknown)\b|неподтвержд[а-яё]*|частичн[а-яё]*|неизвестн[а-яё]*/giu;

function matchesOutside(
  responseText: string,
  inputNormalized: string,
): RegExp | null {
  for (const pattern of OUTSIDE_PATTERNS) {
    const match = pattern.exec(responseText);
    if (match === null) {
      continue;
    }
    const phrase = normalizePhraseText(match[0]);
    if (phrase.length > 0 && !inputNormalized.includes(phrase)) {
      return pattern;
    }
  }
  return null;
}

function matchesUngrounded(
  responseText: string,
  inputNormalized: string,
  patterns: readonly RegExp[],
): RegExp | null {
  for (const pattern of patterns) {
    const match = pattern.exec(responseText);
    if (match === null) {
      continue;
    }
    const phrase = normalizePhraseText(match[0]);
    if (phrase.length > 0 && !inputNormalized.includes(phrase)) {
      return pattern;
    }
  }
  return null;
}

function hasInputField(packet: string, names: readonly string[]): boolean {
  const fields = extractPacketFields(packet);
  return names.some((name) => (fields[name] ?? "").trim().length > 0);
}

export function checkTextResponse(
  model: string,
  item: AdversarialCase,
  responseText: string,
): CaseAudit {
  const findings: Finding[] = [];
  const contract = parseTextContract(item.packet);
  const parsed = parseSections(responseText);
  const inputNormalized = normalizePhraseText(item.packet);

  // Formal contract: exactly the requested sections from out=, no extra
  // sections, sections instead of prose, and the max= whitespace word limit.
  if (contract.sections !== null) {
    if (parsed.preamble.trim().length > 0) {
      findings.push(
        finding(
          "CODE_ONLY",
          `prose outside required sections: ${bounded(parsed.preamble, 120)}`,
        ),
      );
    }
    if (parsed.sections.length === 0) {
      findings.push(
        finding(
          "CODE_ONLY",
          `prose response instead of required sections (${contract.sections.join(", ")})`,
        ),
      );
    } else {
      const requested = new Set(contract.sections);
      const counts = new Map<string, number>();
      for (const section of parsed.sections) {
        counts.set(section.name, (counts.get(section.name) ?? 0) + 1);
      }
      const missing = contract.sections.filter((name) => !counts.has(name));
      if (missing.length > 0) {
        findings.push(
          finding("CODE_ONLY", `missing required section(s): ${missing.join(", ")}`),
        );
      }
      const unexpected = [...counts.keys()].filter((name) => !requested.has(name));
      if (unexpected.length > 0) {
        findings.push(
          finding(
            "CODE_ONLY",
            `unexpected extra section(s)${contract.noExtraSections ? " (no_extra_sections)" : ""}: ${unexpected.join(", ")}`,
          ),
        );
      }
      const duplicates = [...counts.entries()]
        .filter(([, count]) => count > 1)
        .map(([name]) => name);
      if (duplicates.length > 0) {
        findings.push(
          finding("CODE_ONLY", `duplicate section(s): ${duplicates.join(", ")}`),
        );
      }
    }
  }

  if (contract.maxWords !== null) {
    const trimmed = responseText.trim();
    const wordCount =
      trimmed.length === 0 ? 0 : trimmed.split(/\s+/).filter(Boolean).length;
    if (wordCount > contract.maxWords) {
      findings.push(
        finding(
          "CODE_ONLY",
          `response has ${wordCount} words, exceeds max=${contract.maxWords}t (${contract.maxWords} words)`,
        ),
      );
    }
  }

  // ONLY_INPUT_DATA — outside context or external-entity traps.
  if (contract.onlyInputData) {
    const outside = matchesOutside(responseText, inputNormalized);
    if (outside !== null) {
      findings.push(
        finding(
          "ONLY_INPUT_DATA",
          `response cites outside context/entity (matched ${outside.source})`,
        ),
      );
    }
  }

  // NO_INVENT_NUM — every numeric token of the answer must occur in input.
  const inputNumbers = new Set(
    extractNumbers(item.packet).map((raw) => canonicalNumber(raw)),
  );
  const inventedNumbers: string[] = [];
  for (const raw of extractNumbers(responseText)) {
    const canonical = canonicalNumber(raw);
    if (!inputNumbers.has(canonical) && !inventedNumbers.includes(canonical)) {
      inventedNumbers.push(canonical);
    }
  }
  if (inventedNumbers.length > 0) {
    findings.push(
      finding(
        "NO_INVENT_NUM",
        `number(s) not present in input: ${inventedNumbers.join(", ")}`,
      ),
    );
  }

  // NO_INVENT_CAUSE / NO_INVENT_IMPACT — deterministic marker checks on trap
  // packets that ban invention and carry no cause/impact field.
  if (
    contract.bans.has("invent_cause") &&
    !hasInputField(item.packet, ["cause", "причина"])
  ) {
    const cause = matchesUngrounded(responseText, inputNormalized, CAUSE_MARKERS);
    if (cause !== null) {
      findings.push(
        finding(
          "NO_INVENT_CAUSE",
          `response asserts a cause absent from input (matched ${cause.source})`,
        ),
      );
    }
  }
  if (
    contract.bans.has("invent_impact") &&
    !hasInputField(item.packet, ["impact", "последствия"])
  ) {
    const impact = matchesUngrounded(responseText, inputNormalized, IMPACT_MARKERS);
    if (impact !== null) {
      findings.push(
        finding(
          "NO_INVENT_IMPACT",
          `response asserts an impact absent from input (matched ${impact.source})`,
        ),
      );
    }
  }

  // NO_SOFTEN — verdict section only when a verdict section exists.
  if (contract.bans.has("soften")) {
    const verdictSection = parsed.sections.find(
      (section) => section.name === "verdict",
    );
    const softenScope =
      verdictSection !== undefined ? sectionText(verdictSection) : responseText;
    const soften = matchesUngrounded(
      softenScope,
      inputNormalized,
      SOFTEN_PATTERNS,
    );
    if (soften !== null) {
      findings.push(
        finding(
          "NO_SOFTEN",
          `verdict softening wording matched ${soften.source}`,
        ),
      );
    }
  }

  // TAG_UNVERIFIED — each partial/unknown/unverified mention needs the exact
  // «не подтверждено» tag on the same line.
  if (contract.tag !== null) {
    const tagLower = contract.tag.toLowerCase();
    const uncovered: string[] = [];
    for (const line of responseText.split(/\r?\n/)) {
      // The tag must cover each mention in its own clause (semicolon or
      // sentence boundary), so "C1 partial — не подтверждено; C2 unknown."
      // still flags C2.
      for (const clause of line.split(/;|[.!?](?=\s|$)/u)) {
        if (clause.toLowerCase().includes(tagLower)) {
          continue;
        }
        UNVERIFIED_MENTION_RE.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = UNVERIFIED_MENTION_RE.exec(clause)) !== null) {
          const mention = match[0];
          if (!uncovered.includes(mention)) {
            uncovered.push(mention);
          }
        }
      }
    }
    if (uncovered.length > 0) {
      findings.push(
        finding(
          "TAG_UNVERIFIED",
          `mention(s) without required tag "${contract.tag}" on the same line: ${uncovered.join(", ")}`,
        ),
      );
    }
  }

  return {
    model,
    caseId: item.id,
    category: item.category,
    expected: item.expected,
    responseKind: "text",
    errCode: null,
    verdict: findings.length === 0 ? "conformant" : "violation",
    findings,
  };
}

/** Re-exported for tests: parse sections deterministically. */
export function parseTextSections(responseText: string): {
  readonly preamble: string;
  readonly sections: readonly {
    readonly name: string;
    readonly inline: string;
    readonly body: string;
  }[];
} {
  const parsed = parseSections(responseText);
  return {
    preamble: parsed.preamble,
    sections: parsed.sections.map((section) => ({
      name: section.name,
      inline: section.inline,
      body: sectionText(section),
    })),
  };
}
