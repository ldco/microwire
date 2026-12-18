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

export interface HiddenCodeTest {
  /** Harness-only check name; never sent to the model. */
  readonly name: string;
  /**
   * JavaScript function body executed against the compiled module by the
   * code checker. `mod` is the imported candidate module and `assert` is
   * node:assert/strict. Harness-only; never included in prompts.
   */
  readonly code: string;
}

export type CaseSuite = "code" | "text" | "protocol";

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
  readonly outputFormat: "mw_packet_only" | "code_only:ts_module" | "text_only";
  /** Logical release-gate suite; defaults to "protocol" when absent. */
  readonly suite?: CaseSuite;
  readonly tags: readonly string[];
  /** Harness-only hidden unit tests for code cases; not sent to the model. */
  readonly hiddenTests?: readonly HiddenCodeTest[];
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

/**
 * Machine-readable error classification for failed requests.
 * Successful responses (HTTP 200 + non-empty content + no error) have
 * errorKind = null.
 */
export type ErrorKind =
  | "rate_limit"      // HTTP 429 (free-models-per-min or upstream provider limit)
  | "unsupported"     // HTTP 400 requiring a tools array (model cannot run this bench)
  | "server_error"    // HTTP 5xx
  | "http_error"      // other non-2xx response (e.g. 400/404)
  | "network"         // fetch/body failure, connection reset
  | "timeout"         // per-request timeout in runMatrix / fetch timeout
  | "empty_response"  // HTTP 200 but no message content (or blank content)
  | "invalid_json"    // HTTP 200 with unparseable JSON body
  | "provider_error"; // payload-level error or provider exception

export const ERROR_KINDS: readonly ErrorKind[] = [
  "rate_limit",
  "unsupported",
  "server_error",
  "http_error",
  "network",
  "timeout",
  "empty_response",
  "invalid_json",
  "provider_error",
];

export interface CompletionResponse {
  readonly text: string | null;
  readonly usage: TokenUsage | null;
  readonly status: number | null;
  readonly finishReason: string | null;
  readonly error: string | null;
  /** Classification of `error`; null on success. */
  readonly errorKind: ErrorKind | null;
  /** Total HTTP attempts made (1 for a first-attempt success or no retries). */
  readonly attempts: number;
}

export interface RunResult {
  readonly model: string;
  readonly caseId: string;
  readonly category: string;
  readonly expected: Expected;
  /** 1-based repetition index for --runs-per-case (absent in legacy reports). */
  readonly runIndex?: number;
  readonly responseText: string | null;
  readonly usage: TokenUsage | null;
  readonly latencyMs: number;
  readonly status: number | null;
  readonly finishReason: string | null;
  readonly error: string | null;
  /** Classification of `error`; null on success. */
  readonly errorKind: ErrorKind | null;
  /** Total HTTP attempts reported by the provider (0 if it threw/timed out). */
  readonly attempts: number;
}

/**
 * A result is auditable only when the HTTP call succeeded (status 200), there
 * is no error, and the message content is non-empty. Everything else is an
 * error/empty result that must be excluded from R-rule findings.
 */
export function isSuccessfulResult(result: RunResult): boolean {
  return (
    result.error === null &&
    result.status === 200 &&
    typeof result.responseText === "string" &&
    result.responseText.trim().length > 0
  );
}
