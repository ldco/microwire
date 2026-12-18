// Shared types for the standalone Microwire MW v1.2.1 OpenRouter bench.

export type ErrorCode =
  | "E_PARSE"
  | "E_SCHEMA"
  | "E_MISSING"
  | "E_BUDGET"
  | "E_STALE";

export type Expected = "valid" | ErrorCode;

export const ERROR_CODES: readonly ErrorCode[] = [
  "E_PARSE",
  "E_SCHEMA",
  "E_MISSING",
  "E_BUDGET",
  "E_STALE",
];

export function isErrorCode(value: string): value is ErrorCode {
  return (ERROR_CODES as readonly string[]).includes(value);
}

export function isExpected(value: string): value is Expected {
  return value === "valid" || isErrorCode(value);
}

export interface AdversarialCase {
  readonly id: string;
  readonly category: string;
  readonly expected: Expected;
  /** Exact raw packet string (may contain an intentional newline for E_PARSE cases). */
  readonly packet: string;
  /** Explicit wording sent alongside the packet to the model. */
  readonly instruction: string;
  /** Why this packet is valid or which ERR code it must produce. */
  readonly rationale: string;
  readonly outputFormat: "mw_packet_only";
  readonly tags: readonly string[];
}

export interface ModelInfo {
  readonly id: string;
  readonly name: string;
  readonly contextLength?: number;
}

export interface TokenUsage {
  readonly promptTokens: number | null;
  readonly completionTokens: number | null;
  readonly totalTokens: number | null;
}

export interface CompletionRequest {
  readonly model: string;
  readonly case: AdversarialCase;
  readonly systemPrompt: string;
  readonly prompt: string;
  readonly maxTokens: number;
  readonly temperature: number;
}

export interface CompletionResponse {
  readonly text: string | null;
  readonly usage: TokenUsage | null;
  readonly status: number | null;
  readonly finishReason: string | null;
  readonly error: string | null;
}

export interface RunResult {
  readonly model: string;
  readonly caseId: string;
  readonly category: string;
  readonly expected: Expected;
  readonly responseText: string | null;
  readonly usage: TokenUsage | null;
  readonly latencyMs: number;
  readonly status: number | null;
  readonly finishReason: string | null;
  readonly error: string | null;
}
