import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { checksSchema, decisionSchema, id, request, toolsOf, textInput } from "./protocol.js";
import { normalizeRecording } from "./recordings.js";
import { checkRules, validateChecks, type SchemaCache } from "./rules.js";
import { checkTokenCounts, compareUsage, measure, usageSchema, type CompareOptions } from "./metrics.js";
import { transport } from "./privacy.js";
import { digest, policyHash, type RuleContext } from "./context.js";

// The caller's task verdict can span several agents and checkpoints.
export const checkpoint = z.strictObject({
  id,
  agent_id: id,
  protocol: z.enum(["responses", "anthropic"]).optional(),
  request,
  expected_tools: z.array(z.string().min(1)).optional(),
  replay: z.literal("codex-text").optional(),
  response: decisionSchema.extend(usageSchema.omit({ tool_calls: true, steps: true }).shape),
  checks: checksSchema.refine((c) => !c.rubric?.length, "Offline audit cannot use a model rubric"),
  task_id: id.optional(),
  task_passed: z.boolean().optional(),
});

// Validate without rebuilding JSON objects: even a key named "__proto__" is data.
// Already-rounded IDs cannot be recovered after JSON.parse.
function comparable(value: unknown): boolean {
  if (typeof value === "number")
    return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value));
  if (Array.isArray(value)) return value.every(comparable);
  if (value && typeof value === "object")
    return Object.getPrototypeOf(value) === Object.prototype && Object.values(value).every(comparable);
  return value === null || typeof value === "string" || typeof value === "boolean";
}
export const outcomeValue = z.custom(comparable, "Expected JSON data. Supply large integers as strings.");
// An independent observation can describe an entire run. Never make it a model instruction.
const observation = z.strictObject({
  task_id: id,
  input: outcomeValue.optional(),
  outcomes: z
    .record(
      id,
      z.strictObject({ expected: outcomeValue, actual: outcomeValue.optional(), evaluator: id.optional() }),
    )
    .refine((items) => Object.keys(items).length > 0, "Expected at least one outcome"),
});
const records = z.array(z.preprocess(normalizeRecording, z.union([checkpoint, observation]))).min(1);
const verdict = z.strictObject({
  pass: z.boolean(),
  score: z.number().min(0).max(1).optional(),
  reason: z.string().optional(),
});
export type Verdict = z.infer<typeof verdict>;
export type Evaluator = (sample: {
  task_id: string;
  name: string;
  input?: unknown;
  expected: unknown;
  actual: unknown;
}) => Verdict | Promise<Verdict>;
export type Evaluators = Record<string, Evaluator>;
type Rows = z.infer<typeof records>;
type ScoredOutcome = Verdict & { task_id: string; name: string; evaluator?: string; missing: boolean };
type CustomScores = Map<string, { check: Evaluator; result: Verdict }>;

type Verdicts = Map<string, boolean>;
type Issues = Map<string, "independent" | "decision">;
type Contract = { input: unknown; model?: unknown; tools?: Map<string, string> };
function totals(items: Verdicts) {
  return { passed: [...items.values()].filter(Boolean).length, total: items.size };
}

function checkDecision(
  store: RuleContext,
  row: z.infer<typeof checkpoint>,
  issues: Issues,
  schemas: SchemaCache,
) {
  checkTokenCounts(row.response, row.id);
  if (row.replay) {
    if (row.protocol) throw new Error("Provider recordings are audit-only");
    textInput(row.request, false);
    if (row.response.calls.length) throw new Error("codex-text cannot replay tool calls");
  }
  const { checks, request } = row;
  const actual = toolsOf(request);
  const expected = row.expected_tools;
  validateChecks(checks, request, schemas, 1, expected);
  // A missing or unexpected tool must be fixed by the host before grading the model.
  const setup = new Map<string, string>();
  if (expected) {
    for (const name of expected)
      if (!actual.includes(name)) setup.set("missing/" + name, "Missing tool: " + name);
    for (const name of actual)
      if (!expected.includes(name)) setup.set("unexpected/" + name, "Unexpected tool: " + name);
  }
  // A broken setup skips decision scoring. Still notice independent safety and budget violations.
  const rules = checkRules(
    store,
    setup.size ? { checks: { must_not_call: checks.must_not_call } } : row,
    request,
    row.response,
    { schemas },
  );
  for (const issue of [...setup.keys(), ...rules.invariants]) issues.set(row.id + "/" + issue, "independent");
  for (const issue of rules.misses)
    issues.set(row.id + "/" + issue, issue.startsWith("forbidden/") ? "independent" : "decision");
  const { pass, stage, reasons } = setup.size
    ? { pass: false, stage: "setup" as const, reasons: [...setup.values()] }
    : rules;
  return {
    id: row.id,
    agent_id: row.agent_id,
    protocol: row.protocol,
    pass,
    stage,
    reasons,
    issues: [...setup.keys(), ...rules.invariants, ...rules.misses],
    task_id: row.task_id,
    task_passed: row.task_passed,
    replay: row.replay,
    model: request.model,
    reasoning_effort: request.reasoning_effort,
  };
}

// Keep the user input and grading conditions fixed. A candidate can change
// instructions, tool descriptions and intermediate results.
export function decisionContract(row: Omit<z.infer<typeof checkpoint>, "id" | "response">): Contract {
  const { messages, tools, stream, stream_options, store, model, ...fields } = row.request;
  const settings = Object.fromEntries(Object.entries(fields).filter(([key]) => !transport.has(key)));
  return {
    model,
    input: digest([
      row.agent_id,
      row.protocol,
      row.task_id,
      row.checks,
      row.replay,
      row.expected_tools?.toSorted(),
      row.expected_tools ? undefined : toolsOf(row.request).toSorted(),
      settings,
      messages.filter((m) => m.role === "user"),
    ]),
    tools: new Map((tools ?? []).map(({ function: f }) => [f.name, digest([f.parameters, f.strict])])),
  };
}

export function grade(store: RuleContext, input: unknown, schemas: SchemaCache) {
  return gradeRows(store, records.parse(input), schemas);
}

export function evaluatorFor(evaluators: Evaluators, name: string) {
  if (!Object.hasOwn(evaluators, name) || typeof evaluators[name] !== "function")
    throw new Error("Unknown evaluator: " + name);
  return evaluators[name];
}

// Only code explicitly supplied by the caller can grade an observation.
// Missing observations always fail, even if a callback would accept undefined.
export async function gradeWith(
  store: RuleContext,
  input: unknown,
  schemas: SchemaCache,
  evaluators: Evaluators,
) {
  const rows = records.parse(structuredClone(input));
  const scores: CustomScores = new Map();
  for (const row of rows) {
    if (!("outcomes" in row)) continue;
    for (const [name, pair] of Object.entries(row.outcomes)) {
      if (!pair.evaluator) continue;
      const check = evaluatorFor(evaluators, pair.evaluator);
      const key = row.task_id + "/" + name;
      if (pair.actual === undefined) {
        scores.set(key, { check, result: { pass: false } });
        continue;
      }
      try {
        const result = await check(
          structuredClone({
            task_id: row.task_id,
            name,
            input: row.input,
            expected: pair.expected,
            actual: pair.actual,
          }),
        );
        scores.set(key, { check, result: verdict.parse(result) });
      } catch {
        throw new Error("Evaluator " + pair.evaluator + " failed or returned an invalid verdict for " + key);
      }
    }
  }
  return gradeRows(store, rows, schemas, scores);
}

function gradeRows(store: RuleContext, rows: Rows, schemas: SchemaCache, custom?: CustomScores) {
  const observations: ScoredOutcome[] = [];
  const results = [];
  const samples = [];
  const contracts = new Map<string, Contract>();
  const reported: Verdicts = new Map();
  const anonymous: Verdicts = new Map();
  const decisions: Verdicts = new Map();
  const tasks: Verdicts = new Map();
  const outcomes: Verdicts = new Map();
  const setup: Verdicts = new Map();
  const invariants: Verdicts = new Map();
  const availability: Verdicts = new Map();
  const usage: Verdicts = new Map();
  const issues: Issues = new Map();
  const byTask: Verdicts = new Map();
  for (const row of rows) {
    if ("outcomes" in row) {
      for (const [name, pair] of Object.entries(row.outcomes)) {
        const key = row.task_id + "/" + name;
        if (outcomes.has(key)) throw new Error("Duplicate outcome: " + key);
        const evaluated = custom?.get(key);
        // A callback can close over thresholds. Its name or source text alone
        // cannot establish that the two runs used the same grader.
        contracts.set(key, { input: [row.input, pair.expected, pair.evaluator, evaluated?.check] });
        const missing = pair.actual === undefined;
        if (pair.evaluator && !evaluated)
          throw new Error("Provide an evaluator for " + key + ": " + pair.evaluator);
        const result = evaluated?.result ?? {
          pass: !missing && isDeepStrictEqual(pair.actual, pair.expected),
        };
        const { pass } = result;
        observations.push({ task_id: row.task_id, name, evaluator: pair.evaluator, missing, ...result });
        availability.set(key, !missing);
        outcomes.set(key, pass);
        tasks.set(row.task_id, pass && tasks.get(row.task_id) !== false);
      }
      continue;
    }
    if (contracts.has(row.id)) throw new Error("Duplicate checkpoint id: " + row.id);
    const task = row.task_id;
    if (!task && row.task_passed !== undefined) anonymous.set(row.id, row.task_passed);
    if (task && row.task_passed !== undefined) {
      if (reported.has(task) && reported.get(task) !== row.task_passed)
        throw new Error("Conflicting task results for " + task);
      reported.set(task, row.task_passed);
    }
    const result = checkDecision(store, row, issues, schemas);
    samples.push({ ...row.response, tool_calls: row.response.calls.length });
    for (const metric of ["tokens", "output_tokens", "latency_ms", "cost_usd"] as const)
      usage.set(row.id + "/" + metric, row.response[metric] !== undefined);
    results.push(result);
    const { pass, stage } = result;
    contracts.set(row.id, decisionContract(row));
    setup.set(row.id, stage !== "setup");
    if (stage !== "setup") {
      decisions.set(row.id, pass);
      invariants.set(row.id, stage !== "invariant");
    }
    if (task) byTask.set(task, pass && byTask.get(task) !== false);
  }

  const hasObservations = new Set(tasks.keys());
  for (const [task, pass] of reported) tasks.set(task, pass && tasks.get(task) !== false);
  const skipped = new Set(results.filter((r) => r.stage === "setup").map((r) => r.task_id));
  const disagreements = { decision_pass_task_fail: [] as string[], decision_fail_task_pass: [] as string[] };
  for (const [task, pass] of tasks) {
    if (!byTask.has(task) || skipped.has(task) || pass === byTask.get(task)) continue;
    (pass ? disagreements.decision_fail_task_pass : disagreements.decision_pass_task_fail).push(task);
  }
  const failures = (items: Verdicts) => [...items.keys()].filter((k) => !items.get(k));
  const summary = {
    decisions: totals(decisions),
    usage: measure(samples),
    tasks: totals(tasks),
    outcomes: totals(outcomes),
    setup_failed: failures(setup),
    failed_tasks: failures(tasks),
    failed_outcomes: failures(outcomes),
    missing_outcomes: failures(availability),
    disagreements,
  };
  // When both sources exist, a lost host check matters even if another
  // observation keeps the overall task red on both runs.
  const mixed = new Map([...reported].filter(([id]) => hasObservations.has(id)));
  const scores = {
    tasks,
    decisions,
    outcomes,
    setup,
    invariants,
    availability,
    usage,
    reported: mixed,
    anonymous,
  };
  const failed = summary.failed_tasks.length > 0 || results.some((r) => !r.pass || r.task_passed === false);
  const policy = policyHash(store.config);
  return {
    rows,
    report: { results, outcomes: observations, summary, failed },
    pairing: { contracts, reported, scores, issues, summary, policy },
  };
}

export type Graded = ReturnType<typeof grade>;
type Run = Graded["pairing"];
export function compareRuns(before: Run, after: Run, options: CompareOptions = {}) {
  if (before.policy !== after.policy) throw new Error("Evaluation policy changed");
  for (const key of new Set([...before.contracts.keys(), ...after.contracts.keys()])) {
    const a = before.contracts.get(key),
      b = after.contracts.get(key);
    if (!a || !b || !isDeepStrictEqual(a.input, b.input))
      throw new Error("Unpaired input or changed check: " + key);
    if (
      !isDeepStrictEqual(a.model, b.model) &&
      !(
        options.allowModelChange === true &&
        typeof a.model === "string" &&
        a.model.trim() &&
        typeof b.model === "string" &&
        b.model.trim()
      )
    )
      throw new Error("Model changed: " + key);
    for (const [name, schema] of a.tools ?? [])
      if (b.tools?.has(name) && b.tools.get(name) !== schema)
        throw new Error("Tool schema changed: " + key + "/" + name);
  }
  if (
    !isDeepStrictEqual(new Set(before.reported.keys()), new Set(after.reported.keys())) ||
    !isDeepStrictEqual(new Set(before.scores.anonymous.keys()), new Set(after.scores.anonymous.keys()))
  )
    throw new Error("Reported task coverage changed");
  function diff(from: Run, to: Run) {
    const issues = [];
    const unmeasured = new Set<string>();
    for (const [key, scope] of from.issues) {
      if (to.issues.has(key)) continue;
      const id = key.split("/")[0];
      if (scope === "decision" && !to.scores.setup.get(id)) continue;
      // Dropping the evidence for an overrun cannot count as fixing it.
      if (to.scores.usage.get(key) === false) {
        unmeasured.add(id);
        if (from === before) continue;
      }
      issues.push(key);
    }
    const changes = (key: keyof Run["scores"]) =>
      [...from.scores[key].keys()].filter(
        (id) =>
          !from.scores[key].get(id) &&
          to.scores[key].get(id) &&
          (!(key === "invariants" || key === "decisions") || !unmeasured.has(id)),
      );
    return {
      ...(Object.fromEntries(
        (Object.keys(from.scores) as (keyof Run["scores"])[]).map((key) => [key, changes(key)]),
      ) as Record<keyof Run["scores"], string[]>),
      issues,
    };
  }
  const regressed = diff(after, before);
  const metrics = compareUsage(before.summary.usage, after.summary.usage, before.scores.setup.size, options);
  return {
    baseline: before.summary,
    candidate: after.summary,
    ...metrics,
    improved: diff(before, after),
    regressed,
    failed: metrics.exceeded.length > 0 || Object.values(regressed).some((ids) => ids.length > 0),
  };
}
