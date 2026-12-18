// Structured JSON and Markdown report rendering for bench runs.

import type { AdversarialCase, RunResult } from "./types.ts";
import type { AuditReport, RuleId } from "./auditor.ts";
import { RULE_IDS } from "./auditor.ts";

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
}

export interface BenchReport {
  readonly schemaVersion: 1;
  readonly generatedAt: string;
  readonly mode: "run" | "dry-run";
  readonly provider: "mock" | "live";
  readonly config: BenchConfig;
  readonly cases: readonly AdversarialCase[];
  readonly plan: BenchPlan;
  readonly results: readonly RunResult[];
  readonly audit: AuditReport | null;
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
  lines.push(`- Base URL: ${report.config.baseUrl}`);
  lines.push(
    `- Request policy: concurrency=${report.config.concurrency}, timeoutMs=${report.config.timeoutMs}, maxTokens=${report.config.maxTokens}, temperature=${report.config.temperature}`,
  );
  const filter = report.config.modelFilter;
  lines.push(`- Model filter: ${filter === null ? "(none)" : filter}`);
  lines.push(
    `- Model limit: ${report.config.limit === null ? "(none)" : String(report.config.limit)}`,
  );
  lines.push(
    `- Model list source: ${report.plan.modelListSource}`,
  );
  lines.push(
    `- Selected models: ${report.plan.models.length === 0 ? "(none)" : report.plan.models.join(", ")}`,
  );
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
  lines.push("## Summary (findings per rule; no rating or score)");
  lines.push("");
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
    `| **all models** | - | ${report.results.length} | - | ${sumFindings(audit)} | ${totalCounts.join(" | ")} |`,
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

  lines.push("## Per-case verdicts");
  lines.push("");
  for (const model of report.plan.models) {
    lines.push(`### ${model}`);
    lines.push("");
    const modelCases = audit.perCase.filter((entry) => entry.model === model);
    if (modelCases.length === 0) {
      lines.push("(no cases)");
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

  const errored = report.results.filter((result) => result.error !== null);
  lines.push("## Request errors");
  lines.push("");
  if (errored.length === 0) {
    lines.push("None.");
  } else {
    lines.push("| Model | Case | Latency ms | Error |");
    lines.push("| --- | --- | --- | --- |");
    for (const result of errored) {
      lines.push(
        `| ${cell(result.model)} | ${cell(result.caseId)} | ${result.latencyMs} | ${cell(result.error ?? "")} |`,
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
  mode: "run" | "dry-run",
  provider: "mock" | "live",
  generatedAt: string,
): string {
  const stamp = generatedAt.replace(/[:.]/g, "-");
  return `report-${mode}-${provider}-${stamp}`;
}
