import { spawnSync } from "node:child_process";
import { accessSync, constants, lstatSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { z } from "zod";
import { digest, policyHash, type RuleContext } from "./context.js";
import { clean } from "./privacy.js";
import { id } from "./protocol.js";
import {
  checkTokenCounts,
  compareUsage,
  measure,
  usageNames,
  usageSchema,
  type CompareOptions,
} from "./metrics.js";

const positive = z.int().positive();
const decision = z.strictObject({
  id,
  pass: z.boolean(),
  stage: z.enum(["passed", "setup", "missing", "invariant", "outcome", "rubric"]),
  issues: z.array(id).optional(),
});
const observation = z.strictObject({
  name: id,
  pass: z.boolean(),
  missing: z.boolean(),
  score: z.number().min(0).max(1).optional(),
});
const trial = z.strictObject({
  task_id: id,
  trial: positive,
  pass: z.boolean(),
  task_passed: z.boolean().optional(),
  decisions: z.array(decision),
  outcomes: z.array(observation),
  usage: usageSchema,
  violations: z.array(z.enum(["tokens", "latency_ms", "steps"])),
});
export type Trial = z.infer<typeof trial>;
const experiment = z.object({
  format: z.literal("agent-healer/1"),
  kind: z.enum(["task", "decision", "recorded"]),
  created_at: z.iso.datetime(),
  commit: z.string().optional(),
  repeat: positive,
  dataset: z.hex().length(64),
  policy: z.hex().length(64),
  model: z.string().trim().min(1).optional(),
  backend: z.string(),
  data: z.array(trial).min(1),
});
type Experiment = z.infer<typeof experiment>;
const total = (rows: { pass: boolean }[]) => ({
  passed: rows.filter((r) => r.pass).length,
  total: rows.length,
});

export function summarize(data: Trial[]) {
  const groups = new Map<string, Trial[]>();
  for (const row of data) {
    checkTokenCounts(row.usage, row.task_id);
    if (!groups.has(row.task_id)) groups.set(row.task_id, []);
    groups.get(row.task_id)!.push(row);
  }
  const by_task = Array.from(groups, ([task_id, rows]) => {
    const { passed, total: count } = total(rows);
    return { task_id, passed, total: count, rate: passed / count };
  });
  return {
    trials: total(data),
    tasks: total(data.flatMap((r) => (r.task_passed === undefined ? [] : [{ pass: r.task_passed }]))),
    decisions: total(data.flatMap((r) => r.decisions)),
    outcomes: total(data.flatMap((r) => r.outcomes)),
    consistent: { passed: by_task.filter((g) => g.passed === g.total).length, total: by_task.length },
    unstable: by_task.filter((g) => g.passed && g.passed < g.total).map((g) => g.task_id),
    by_task,
    usage: measure(data.map((row) => row.usage)),
  };
}

export function experimentInfo(
  workspace: RuleContext,
  kind: Experiment["kind"],
  dataset: unknown,
  repeat: number,
  backend: string,
  model?: string,
) {
  const git = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: workspace.root,
    encoding: "utf8",
    timeout: 1500,
  });
  const commit =
    git.status === 0 && /^[a-f0-9]{40,64}$/.test(git.stdout.trim()) ? git.stdout.trim() : undefined;
  return {
    format: "agent-healer/1" as const,
    kind,
    created_at: new Date().toISOString(),
    commit,
    model,
    backend,
    repeat,
    dataset: digest(dataset),
    policy: policyHash(workspace.config),
  };
}

// Only labels can contain user text. Keep distinct labels distinct, even when
// they redact to the same placeholder. Never rewrite digests or measurements.
export function reportFor(info: Omit<Experiment, "data">, rows: Trial[], root: string) {
  const label = (s: string) => (clean(s, root) === s ? s : "masked-" + digest(s).slice(0, 20));
  const data = rows.map((row) => ({
    ...row,
    task_id: label(row.task_id),
    outcomes: row.outcomes.map((o) => ({ ...o, name: label(o.name) })),
    decisions: row.decisions.map(({ id, pass, stage, issues }) => ({
      id: label(id),
      pass,
      stage,
      // Tool names can come from an untrusted response.
      issues: issues?.length
        ? issues.map((code) =>
            code.includes("/") ? code.split("/")[0] + "-" + digest(code).slice(0, 12) : code,
          )
        : undefined,
    })),
  }));
  const summary = summarize(data);
  const model = info.model?.trim() ? label(info.model.trim()) : undefined;
  return { ...info, model, data, summary, failed: summary.trials.passed !== summary.trials.total };
}

export function outputFile(file?: string) {
  if (file === undefined) return;
  if (!file || file.endsWith(sep) || lstatSync(file, { throwIfNoEntry: false }))
    throw new Error("Choose a new experiment file with --out");
  const parent = realpathSync(dirname(file));
  if (!statSync(parent).isDirectory()) throw new Error("Expected a directory for --out");
  accessSync(parent, constants.W_OK | constants.X_OK);
  const destination = join(parent, basename(file));
  return (report: Experiment) =>
    writeFileSync(destination, JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
}

// Recompute every aggregate from the individual trials. Never trust a saved total.
function counts(run: Experiment) {
  const trials = new Set<string>();
  const coverage = new Map<string, string>();
  const scores: Record<string, Map<string, number>> = {
    trials: new Map(),
    tasks: new Map(),
    decisions: new Map(),
    issues: new Map(),
    outcomes: new Map(),
    availability: new Map(),
    usage: new Map(),
    budgets: new Map(),
  };
  function add(group: string, key: string, ok: boolean) {
    const groupScores = scores[group];
    groupScores.set(key, (groupScores.get(key) ?? 0) + Number(ok));
  }
  for (const row of run.data) {
    const { task_id: key, trial, task_passed, decisions, outcomes, violations } = row;
    const identifier = key + "/" + trial;
    if (trial > run.repeat || trials.has(identifier))
      throw new Error("Invalid or duplicate trial: " + identifier);
    trials.add(identifier);
    const checks = [...decisions.map((d) => "d/" + d.id), ...outcomes.map((o) => "o/" + o.name)].sort();
    const contract = JSON.stringify(checks);
    if (new Set(checks).size !== checks.length || (coverage.has(key) && coverage.get(key) !== contract))
      throw new Error("Inconsistent checks for " + key);
    coverage.set(key, contract);
    const validTask =
      run.kind === "task"
        ? outcomes.length && task_passed === outcomes.every((o) => o.pass)
        : !outcomes.length && task_passed === undefined && decisions.length === 1;
    if (
      !validTask ||
      decisions.some((d) => d.pass !== (d.stage === "passed") || (d.pass && d.issues?.length)) ||
      outcomes.some((o) => o.missing && o.pass) ||
      row.pass !== (task_passed !== false && decisions.every((d) => d.pass) && !violations.length)
    )
      throw new Error("Inconsistent trial verdict: " + identifier);
    add("trials", key, row.pass);
    if (task_passed !== undefined) add("tasks", key, task_passed);
    for (const d of decisions) {
      const ref = key + "/" + d.id;
      add("decisions", ref, d.pass);
      // A new safety failure or a missing decision matters even on a failing trial.
      const issues = new Set(d.issues);
      if (["missing", "setup", "invariant"].includes(d.stage)) issues.add(d.stage);
      for (const issue of issues) {
        const code = ref + "/" + issue;
        scores.issues.set(code, (scores.issues.get(code) ?? 0) - 1);
      }
    }
    for (const o of outcomes) {
      add("outcomes", key + "/" + o.name, o.pass);
      add("availability", key + "/" + o.name, !o.missing);
    }
    for (const name of usageNames) add("usage", key + "/" + name, row.usage[name] !== undefined);
    for (const name of ["tokens", "latency_ms", "steps"] as const)
      add("budgets", key + "/" + name, !violations.includes(name));
  }
  if (coverage.size * run.repeat !== trials.size) throw new Error("Incomplete trial coverage");
  return scores;
}

export function compareExperiments(baseline: unknown, candidate: unknown, options: CompareOptions = {}) {
  const before = experiment.parse(baseline),
    after = experiment.parse(candidate);
  if (
    before.kind !== after.kind ||
    before.repeat !== after.repeat ||
    before.dataset !== after.dataset ||
    before.policy !== after.policy
  )
    throw new Error("Experiment inputs, checks, policy or repeat count changed");
  if (
    (before.backend !== after.backend || before.model !== after.model) &&
    !(options.allowModelChange && before.model && after.model)
  )
    throw new Error("Model changed. Use --allow-model-change with two named models.");
  const a = counts(before),
    b = counts(after);
  function diff(from: typeof a, to: typeof b) {
    return Object.fromEntries(
      Object.entries(from).map(([group, values]) => {
        const changed = [];
        for (const [id, score] of values) {
          const other = to[group].get(id) ?? (group === "issues" ? 0 : undefined);
          if (other === undefined) throw new Error("Unpaired result: " + id);
          if (other > score) changed.push(id);
        }
        return [group, changed];
      }),
    );
  }
  const improved = diff(a, b),
    regressed = diff(b, a);
  const previous = summarize(before.data),
    current = summarize(after.data);
  const changes = compareUsage(previous.usage, current.usage, before.data.length, options);
  return {
    baseline: previous,
    candidate: current,
    models: [before.model, after.model],
    improved,
    regressed,
    ...changes,
    failed: changes.exceeded.length > 0 || Object.values(regressed).some((ids) => ids.length > 0),
  };
}
