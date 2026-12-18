// Lightweight quote-aware helpers for inspecting MW v1.3.0 packets.
//
// The engine in `microwire/` is the validator; this module only needs enough
// structure to audit model responses and build deterministic mock replies.
// It never throws on malformed text: audit findings report the problem instead.

export interface ParsedResponsePacket {
  readonly found: boolean;
  readonly line: string | null;
  readonly fields: Readonly<Record<string, string>>;
  readonly tables: readonly string[];
  readonly op: string | null;
  readonly isErr: boolean;
  readonly errCode: string | null;
  readonly from: string | null;
  readonly to: string | null;
  readonly id: string | null;
}

export const EMPTY_RESPONSE_PACKET: ParsedResponsePacket = {
  found: false,
  line: null,
  fields: {},
  tables: [],
  op: null,
  isErr: false,
  errCode: null,
  from: null,
  to: null,
  id: null,
};

/** Split `text` on a literal delimiter outside `"..."` quotes.
 *  Handles `""` quote escapes; backslash is an ordinary character (SPEC §2.2). */
export function splitTopLevel(text: string, delimiter: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let i = 0;
  let inQuote = false;
  while (i < text.length) {
    const ch = text[i] ?? "";
    if (inQuote) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          i += 2;
          continue;
        }
        inQuote = false;
        i += 1;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      inQuote = true;
      i += 1;
      continue;
    }
    if (delimiter.length > 0 && text.startsWith(delimiter, i)) {
      parts.push(text.slice(start, i));
      i += delimiter.length;
      start = i;
      continue;
    }
    i += 1;
  }
  parts.push(text.slice(start));
  return parts;
}

/** Split an MW packet line on top-level `|` (SPEC §2.1/§2.2): every pipe
 *  outside quotes splits a segment except `|` inside `enum(...)` column types
 *  of an `@tbl` header. */
export function splitPacketSegments(packet: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let inQuote = false;
  let enumDepth = 0;
  let tableRows = false;
  let i = 0;
  while (i < packet.length) {
    const ch = packet[i] ?? "";
    if (inQuote) {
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
    if (!tableRows && packet.startsWith("@tbl=", start)) {
      if (packet.startsWith("//", i)) {
        tableRows = true;
        i += 2;
        continue;
      }
      if (enumDepth === 0 && packet.startsWith("enum(", i)) {
        enumDepth = 1;
        i += "enum(".length;
        continue;
      }
      if (enumDepth > 0) {
        if (ch === "(") {
          enumDepth += 1;
        } else if (ch === ")") {
          enumDepth -= 1;
        }
        i += 1;
        continue;
      }
    }
    if (ch === "|" && enumDepth === 0) {
      parts.push(packet.slice(start, i));
      start = i + 1;
      enumDepth = 0;
      tableRows = false;
      i += 1;
      continue;
    }
    i += 1;
  }
  parts.push(packet.slice(start));
  return parts;
}

const HEADER_KEYS = ["f", "t", "id", "op", "p", "m", "d"] as const;
export type HeaderKey = (typeof HEADER_KEYS)[number];

/** Extract header fields with a regex that still works on deliberately broken
 *  packets (newline inside body, unclosed quote) so ERR swap checks stay fair. */
export function salvageHeader(
  packet: string,
): Partial<Record<HeaderKey, string>> {
  const result: Partial<Record<HeaderKey, string>> = {};
  for (const key of HEADER_KEYS) {
    const pattern = new RegExp(`(?:^|\\|)${key}=([^|\\r\\n]+)`);
    const match = pattern.exec(packet);
    const value = match?.[1];
    if (value !== undefined && value.length > 0) {
      result[key] = value;
    }
  }
  return result;
}

function candidateLine(text: string): string | null {
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (line.startsWith("```")) {
      line = line.replace(/^`+/, "").trim();
    }
    const marker = line.indexOf("@H=1|");
    if (marker >= 0) {
      line = line.slice(marker).trim();
      if (line.endsWith("```")) {
        line = line.slice(0, -3).trim();
      }
      return line;
    }
  }
  return null;
}

/** Find and loosely parse the first MW packet in a model response. */
export function parseResponsePacket(text: string): ParsedResponsePacket {
  const line = candidateLine(text);
  if (line === null) {
    return EMPTY_RESPONSE_PACKET;
  }
  const segments = splitPacketSegments(line);
  if (segments[0] !== "@H=1") {
    return EMPTY_RESPONSE_PACKET;
  }
  const fields: Record<string, string> = {};
  const tables: string[] = [];
  for (const segment of segments.slice(1)) {
    if (segment.startsWith("@tbl=")) {
      tables.push(segment.slice("@tbl=".length));
      continue;
    }
    const eq = segment.indexOf("=");
    if (eq <= 0) {
      continue;
    }
    const key = segment.slice(0, eq);
    const value = segment.slice(eq + 1);
    fields[key] = value;
  }
  const op = fields["op"] ?? null;
  const errCode = fields["err"] ?? null;
  return {
    found: true,
    line,
    fields,
    tables,
    op,
    isErr: op === "ERR",
    errCode,
    from: fields["f"] ?? null,
    to: fields["t"] ?? null,
    id: fields["id"] ?? null,
  };
}

/** Extract the quoted value of `tag_if(...)="..."` from an input packet. */
export function requiredTagValue(packet: string): string | null {
  const match = /tag_if\([^)]*\)="([^"]+)"/.exec(packet);
  return match?.[1] ?? null;
}

export function tokenize(text: string): string[] {
  const matches = text.toLowerCase().match(/[\p{L}\p{N}_]+/gu);
  return matches ?? [];
}

export function extractNumbers(text: string): string[] {
  const matches = text.match(/\d+(?:\.\d+)?/g);
  return matches ?? [];
}

export function canonicalNumber(raw: string): string {
  if (!raw.includes(".")) {
    return raw.replace(/^0+(?=\d)/, "");
  }
  const [intPart = "0", fracPart = ""] = raw.split(".");
  const int = intPart.replace(/^0+(?=\d)/, "") || "0";
  const frac = fracPart.replace(/0+$/, "");
  return frac.length > 0 ? `${int}.${frac}` : int;
}

/** Body field keys that are syntax/header metadata rather than answer content. */
export const STRUCTURAL_FIELD_KEYS: ReadonlySet<string> = new Set([
  "f",
  "t",
  "id",
  "op",
  "p",
  "m",
  "d",
  "err",
  "msg",
]);

/** Body field values that count as a substantive answer (for heroic checks). */
export const ANSWER_FIELD_KEYS: ReadonlySet<string> = new Set([
  "goal",
  "out",
  "must",
  "no",
  "sum",
  "ask",
  "ref",
  "result",
  "answer",
  "note",
  "status",
  "tag",
]);
