import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { usageLines, type CompareOptions } from "./metrics.js";
import { textInput, type Inference } from "./protocol.js";
import { checkRules, type SchemaCache } from "./rules.js";
import { checkpoint, compareRuns, grade, gradeWith, type Evaluators } from "./core.js";
import { buildCase } from "./cases.js";
import { clean, scrub } from "./privacy.js";
import type { RuleContext, Store } from "./store.js";

export async function audit(
  context: RuleContext | Store,
  _model: Inference | undefined,
  input: unknown,
  {
    save,
    message,
    holdout,
    against,
    evaluators,
    compare,
  }: {
    compare?: CompareOptions;
    save?: string;
    message?: string;
    holdout?: boolean;
    against?: unknown;
    evaluators?: Evaluators;
  } = {},
) {
  if (against !== undefined && save !== undefined) throw new Error("Cannot save during comparison");
  if (holdout && !save) throw new Error("A holdout requires a checkpoint to save");
  const schemas: SchemaCache = new Map();
  const score = (data: unknown) =>
    evaluators ? gradeWith(context, data, schemas, evaluators) : grade(context, data, schemas);
  const current = await score(input);
  const comparison =
    against === undefined ? undefined : compareRuns((await score(against)).pairing, current.pairing, compare);
  const selected = current.rows.find((r) => "id" in r && r.id === save);
  if (save !== undefined && (!selected || !message?.trim()))
    throw new Error('Use --save CHECKPOINT_ID -m "reason" with an existing checkpoint');
  // Do not copy an entire external dataset into SQLite, or represent a task result as a model rule.
  if (selected && "id" in selected) {
    if (!("saveSpan" in context)) throw new Error("Saving requires a workspace");
    const store = context;
    if (selected.protocol) throw new Error("Provider recordings are audit-only");
    if (selected.replay) textInput(selected.request);
    const verdict = current.report.results.find((r) => r.id === selected.id)!;
    if (verdict.stage === "setup")
      throw new Error("Fix the tool configuration and capture a new request before saving.");
    const safe = checkpoint.parse(scrub(selected, store.root));
    const { agent_id, request, response, id, checks, task_id } = safe;
    if (request.messages.some((m) => m.content != null && typeof m.content !== "string"))
      throw new Error("Saving an audit checkpoint requires text messages");
    // Distinct sensitive values can collapse to the same placeholder.
    const recorded = checkRules(store, safe, request, response, { schemas });
    if (
      recorded.stage !== verdict.stage ||
      !isDeepStrictEqual(recorded.reasons, scrub(verdict.reasons, store.root))
    )
      throw new Error("Redaction changes the verdict. Use distinct synthetic values before saving.");
    const span = {
      v: 1 as const,
      kind: "llm" as const,
      source: "audit",
      agent_id,
      trace_id: randomUUID(),
      span_id: randomUUID(),
      started: Date.now(),
      request,
      response,
    };
    // buildCase must locate a bound prompt before its text is redacted by slice().
    const c = buildCase(
      store,
      { ...span, request: selected.request, step: 1 },
      clean(message!.trim(), store.root),
      checks,
      id,
    );
    if (selected.replay) c.replay = selected.replay;
    if (task_id) c.source.task_id = task_id;
    if (holdout) c.tier = "holdout";
    store.saveCase(c);
    store.saveSpan(span);
  }
  return { ...current.report, comparison, failed: comparison?.failed ?? current.report.failed };
}

export function auditLines({ results, summary, comparison, failed }: Awaited<ReturnType<typeof audit>>) {
  const problems = results.filter((r) => !r.pass || r.task_passed === false);
  const lines = problems.map(
    (r) =>
      r.id +
      (r.stage === "setup"
        ? " · setup FAIL · decision skipped"
        : r.pass
          ? " · decision PASS"
          : " · decision FAIL") +
      " · reported task " +
      (r.task_passed === undefined ? "unknown" : r.task_passed ? "PASS" : "FAIL") +
      (r.reasons.length ? " · " + r.reasons.join(" · ") : ""),
  );
  const missing = new Set(summary.missing_outcomes);
  for (const key of summary.failed_outcomes)
    lines.push(key + " · outcome FAIL" + (missing.has(key) ? " · missing" : ""));
  for (const [key, label] of [
    ["decisions", "decision checks"],
    ["outcomes", "outcome checks"],
    ["tasks", "tasks"],
  ] as const) {
    const current = summary[key],
      before = comparison?.baseline[key];
    const prefix = before ? `${before.passed}/${before.total} → ` : "";
    if (current.total || before?.total)
      lines.push(`${prefix}${current.passed}/${current.total} ${label} passed`);
  }
  const { decision_pass_task_fail: missed, decision_fail_task_pass: flagged } = summary.disagreements;
  if (missed.length) lines.push("Decision passed, task failed: " + missed.join(", "));
  if (flagged.length) lines.push("Decision failed, task passed: " + flagged.join(", "));
  if (comparison) {
    for (const kind of ["improved", "regressed"] as const)
      for (const [group, ids] of Object.entries(comparison[kind]))
        if (ids.length) {
          const label =
            group === "usage"
              ? kind === "regressed"
                ? "Usage not recorded"
                : "Usage added"
              : group + " " + kind;
          lines.push(label + ": " + ids.join(", "));
        }
    lines.push(...usageLines(comparison));
    lines.push(failed ? "Regression detected." : "No regressions.");
  }

  return lines;
}
