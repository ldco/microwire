// Structured JSON and Markdown report rendering for bench runs.

import type { AdversarialCase, RunResult } from "./types.ts";
import { ERROR_KINDS, isSuccessfulResult } from "./types.ts";
import type { AuditReport, RuleId } from "./auditor.ts";
import { RULE_IDS } from "./auditor.ts";
import type { SkippedModel } from "./runner.ts";

export interface BenchConfig {
  readonly baseUrl: string;
  readonly concurrency: number;
  readonly timeoutMs: number;
  readonly maxTokens: number;
  readonly temperature: number;
  readonly modelFilter: string | null;
  readonly limit: number | null;
  readonly requestedModels: readonly string[];
  readonly requestedCases: readonly string[];
  readonly freeRpm: number;
  readonly maxRetries: number;
  readonly exclude: readonly string[];
  /** Prompt mode; optional for legacy reports (default "framed"). */
  readonly promptMode?: "framed" | "raw" | "core";
  /** Repetitions per (model, case); optional for legacy reports (default 1). */
  readonly runsPerCase?: number;
}

export type ModelListSource =
  | "mock_catalog"
  | "live_model_list"
  | "explicit_models"
  | "not_fetched_dry_run";

export interface BenchPlan {
  readonly models: readonly string[];
  readonly plannedRequests: number | null;
  readonly modelListSource: ModelListSource;
  readonly note: string | null;
  /** Models skipped during selection (--exclude or auto-skipped toolcall models). */
  readonly skipped: readonly SkippedModel[];
}

export interface BenchAuditSummary {
  readonly cases: number;
  readonly models: number;
  readonly findings_by_rule: Readonly<Record<RuleId, number>>;
}

export interface BenchSummary {
  readonly requests_total: number;
  readonly ok: number;
  readonly errors_total: number;
  readonly errors_by_type: Readonly<Record<string, number>>;
  /** Audit figures cover successful responses only. */
  readonly audit: BenchAuditSummary;
  readonly unsupported_models: readonly string[];
}

export interface BenchReport {
  readonly schemaVersion: 1;
  readonly generatedAt: string;
  readonly mode: "run" | "dry-run" | "reaudit";
  readonly provider: "mock" | "live";
  readonly config: BenchConfig;
  readonly cases: readonly AdversarialCase[];
  readonly plan: BenchPlan;
  readonly results: readonly RunResult[];
  readonly summary: BenchSummary | null;
  readonly audit: AuditReport | null;
  /** Source report path for an offline re-audit (`mode: "reaudit"`). */
  readonly reauditOf?: string;
}

export function buildBenchSummary(
  results: readonly RunResult[],
  audit: AuditReport,
): BenchSummary {
  const errorsByType: Record<string, number> = {};
  for (const kind of ERROR_KINDS) {
    errorsByType[kind] = 0;
  }
  let ok = 0;
  const unsupportedModels: string[] = [];
  for (const result of results) {
    if (isSuccessfulResult(result)) {
      ok += 1;
      continue;
    }
    const kind = result.errorKind ?? "unknown";
    errorsByType[kind] = (errorsByType[kind] ?? 0) + 1;
    if (kind === "unsupported" && !unsupportedModels.includes(result.model)) {
      unsupportedModels.push(result.model);
    }
  }
  const findingsByRule: Record<RuleId, number> = { ...audit.ruleTotals };
  return {
    requests_total: results.length,
    ok,
    errors_total: results.length - ok,
    errors_by_type: errorsByType,
    audit: {
      cases: audit.perCase.length,
      models: audit.summary.length,
      findings_by_rule: findingsByRule,
    },
    unsupported_models: unsupportedModels,
  };
}

function cell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

export function renderMarkdown(report: BenchReport): string {
  const lines: string[] = [];
  lines.push("# Microwire v1.2.1 OpenRouter bench report");
  lines.push("");
  lines.push(`- Generated: ${report.generatedAt}`);
  lines.push(`- Mode: ${report.mode}`);
  lines.push(`- Provider: ${report.provider}`);
  if (report.reauditOf !== undefined) {
    lines.push(`- Reaudit of: ${report.reauditOf}`);
  }
  lines.push(`- Base URL: ${report.config.baseUrl}`);
  lines.push(
    `- Request policy: concurrency=${report.config.concurrency}, timeoutMs=${report.config.timeoutMs}, maxTokens=${report.config.maxTokens}, temperature=${report.config.temperature}, runsPerCase=${report.config.runsPerCase ?? 1}`,
  );
  lines.push(
    `- Retry/pacing policy: max_retries=${report.config.maxRetries}, free_rpm=${report.config.freeRpm}`,
  );
  const filter = report.config.modelFilter;
  lines.push(`- Model filter: ${filter === null ? "(none)" : filter}`);
  lines.push(
    `- Model limit: ${report.config.limit === null ? "(none)" : String(report.config.limit)}`,
  );
  lines.push(
    `- Model exclude: ${report.config.exclude.length === 0 ? "(none)" : report.config.exclude.join(", ")}`,
  );
  lines.push(
    `- Model list source: ${report.plan.modelListSource}`,
  );
  lines.push(
    `- Selected models: ${report.plan.models.length === 0 ? "(none)" : report.plan.models.join(", ")}`,
  );
  if (report.plan.skipped.length > 0) {
    lines.push(
      `- Skipped models: ${report.plan.skipped.map((item) => `${item.id} (${item.reason})`).join("; ")}`,
    );
  }
  lines.push(`- Cases: ${report.cases.length}`);
  lines.push(
    `- Planned requests: ${report.plan.plannedRequests === null ? "(depends on live model list)" : String(report.plan.plannedRequests)}`,
  );
  if (report.plan.note !== null) {
    lines.push(`- Note: ${report.plan.note}`);
  }
  lines.push("");

  if (report.audit === null) {
    lines.push("## Dry run");
    lines.push("");
    lines.push(
      "No network request was made. The plan above lists the model selection and planned request count.",
    );
    lines.push("");
    if (report.plan.skipped.length > 0) {
      lines.push("### Skipped models");
      lines.push("");
      for (const skipped of report.plan.skipped) {
        lines.push(`- \`${skipped.id}\` — ${skipped.reason}`);
      }
      lines.push("");
    }
    lines.push("### Cases in the plan");
    lines.push("");
    lines.push("| Case | Category | Expected |");
    lines.push("| --- | --- | --- |");
    for (const item of report.cases) {
      lines.push(
        `| ${cell(item.id)} | ${cell(item.category)} | ${cell(item.expected)} |`,
      );
    }
    lines.push("");
    return lines.join("\n");
  }

  const audit = report.audit;
  const summary = report.summary;
  lines.push("## Summary (findings per rule; no rating or score)");
  lines.push("");
  if (summary !== null) {
    const errorsByType = ERROR_KINDS.map(
      (kind) => `${kind}=${summary.errors_by_type[kind] ?? 0}`,
    );
    const extraTypes = Object.entries(summary.errors_by_type).filter(
      ([kind]) => !(ERROR_KINDS as readonly string[]).includes(kind),
    );
    for (const [kind, count] of extraTypes) {
      errorsByType.push(`${kind}=${count}`);
    }
    lines.push(`- requests_total: ${summary.requests_total}`);
    lines.push(`- ok: ${summary.ok}`);
    lines.push(`- errors_total: ${summary.errors_total}`);
    lines.push(`- errors_by_type: ${errorsByType.join(", ")}`);
    lines.push(
      `- audit (ok only): audited_cases=${summary.audit.cases}, models=${summary.audit.models}`,
    );
    lines.push("");
  }
  lines.push(
    `| Model | Verdict | Cases | Cases with findings | Total findings | ${RULE_IDS.join(" | ")} |`,
  );
  lines.push(
    `| --- | --- | --- | --- | --- | ${RULE_IDS.map(() => "---").join(" | ")} |`,
  );
  for (const row of audit.summary) {
    const counts = RULE_IDS.map((id) => String(row.findingsByRule[id]));
    lines.push(
      `| ${cell(row.model)} | ${row.verdict} | ${row.cases} | ${row.casesWithFindings} | ${row.totalFindings} | ${counts.join(" | ")} |`,
    );
  }
  const totalCounts = RULE_IDS.map((id) => String(audit.ruleTotals[id]));
  lines.push(
    `| **all models** | - | ${audit.perCase.length} | - | ${sumFindings(audit)} | ${totalCounts.join(" | ")} |`,
  );
  lines.push("");

  lines.push("## Rule catalog");
  lines.push("");
  lines.push("| Rule id | Title | Description |");
  lines.push("| --- | --- | --- |");
  for (const rule of audit.rules) {
    lines.push(
      `| ${rule.id} | ${cell(rule.title)} | ${cell(rule.description)} |`,
    );
  }
  lines.push("");

  lines.push("## Per-case verdicts (successful responses only)");
  lines.push("");
  for (const model of report.plan.models) {
    lines.push(`### ${model}`);
    lines.push("");
    const modelCases = audit.perCase.filter((entry) => entry.model === model);
    if (modelCases.length === 0) {
      lines.push("(no successful audited cases — verdict no_data)");
      lines.push("");
      continue;
    }
    for (const entry of modelCases) {
      const findings =
        entry.findings.length === 0
          ? ""
          : ` — ${entry.findings
              .map((finding) => `${finding.ruleId}: ${finding.detail}`)
              .join("; ")}`;
      lines.push(
        `- \`${entry.caseId}\` (${entry.category}, expected ${entry.expected}): ${entry.verdict}${findings}`,
      );
    }
    lines.push("");
  }

  lines.push("## Skipped / unsupported models");
  lines.push("");
  if (report.plan.skipped.length === 0 && (summary === null || summary.unsupported_models.length === 0)) {
    lines.push("None.");
  } else {
    if (report.plan.skipped.length > 0) {
      lines.push("### Skipped at selection");
      lines.push("");
      for (const skipped of report.plan.skipped) {
        lines.push(`- \`${skipped.id}\` — ${skipped.reason}`);
      }
      lines.push("");
    }
    if (summary !== null && summary.unsupported_models.length > 0) {
      lines.push("### Unsupported at request time (HTTP 400: model requires tools array)");
      lines.push("");
      for (const model of summary.unsupported_models) {
        const count = report.results.filter(
          (result) =>
            result.model === model && result.errorKind === "unsupported",
        ).length;
        lines.push(`- \`${model}\` — ${count} request(s) classified unsupported`);
      }
      lines.push("");
    }
  }
  lines.push("");

  const errored = report.results.filter(
    (result) => !isSuccessfulResult(result),
  );
  lines.push("## Request errors");
  lines.push("");
  if (errored.length === 0) {
    lines.push("None.");
  } else {
    lines.push("| Model | Case | Kind | Attempts | Latency ms | Error |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const result of errored) {
      lines.push(
        `| ${cell(result.model)} | ${cell(result.caseId)} | ${result.errorKind ?? "unknown"} | ${result.attempts} | ${result.latencyMs} | ${cell(result.error ?? "(empty response)")} |`,
      );
    }
  }
  lines.push("");
  return lines.join("\n");
}

function sumFindings(audit: AuditReport): number {
  let total = 0;
  for (const id of RULE_IDS) {
    total += audit.ruleTotals[id as RuleId];
  }
  return total;
}

export function renderJson(report: BenchReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

export function reportFileStem(
  mode: "run" | "dry-run" | "reaudit",
  provider: "mock" | "live",
  generatedAt: string,
): string {
  const stamp = generatedAt.replace(/[:.]/g, "-");
  return `report-${mode}-${provider}-${stamp}`;
}
