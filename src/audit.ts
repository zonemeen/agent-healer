import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { checksSchema, decisionSchema, id, request, toolsOf, type Inference } from "./protocol.js";
import { normalizeRecording } from "./recordings.js";
import { textInput } from "./model.js";
import { checkRules, compileSchema, type SchemaCache } from "./judge.js";
import { buildCase, validateChecks } from "./cases.js";
import { clean, scrub, transport } from "./privacy.js";
import { digest, type RuleContext, type Store } from "./store.js";

// The caller's task verdict can span several agents and checkpoints.
const checkpoint = z.strictObject({
  id,
  agent_id: id,
  protocol: z.enum(["responses", "anthropic"]).optional(),
  request,
  expected_tools: z.array(z.string().min(1)).optional(),
  replay: z.literal("codex-text").optional(),
  response: decisionSchema.extend({
    tokens: z.int().nonnegative().optional(),
    output_tokens: z.int().nonnegative().optional(),
    latency_ms: z.number().nonnegative().optional(),
  }),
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
const outcomeValue = z.custom(comparable, "Expected JSON data. Supply large integers as strings.");
// An independent observation can describe an entire run. Never make it a model instruction.
const observation = z.strictObject({
  task_id: id,
  outcomes: z
    .record(id, z.strictObject({ expected: outcomeValue, actual: outcomeValue.optional() }))
    .refine((items) => Object.keys(items).length > 0, "Expected at least one outcome"),
});
const records = z.array(z.preprocess(normalizeRecording, z.union([checkpoint, observation]))).min(1);
type Verdicts = Map<string, boolean>;
type Issues = Map<string, "independent" | "decision">;
type Contract = { input: unknown; tools?: Map<string, string> };
function totals(items: Verdicts) {
  return { passed: [...items.values()].filter(Boolean).length, total: items.size };
}

function checkDecision(
  store: RuleContext,
  row: z.infer<typeof checkpoint>,
  issues: Issues,
  schemas: SchemaCache,
) {
  const { tokens, output_tokens } = row.response;
  if (tokens !== undefined && output_tokens !== undefined && output_tokens > tokens)
    throw new Error("Output tokens exceed total tokens at " + row.id);
  if (row.replay) {
    if (row.protocol) throw new Error("Provider recordings are audit-only");
    textInput(row.request, false);
    if (row.response.calls.length) throw new Error("codex-text cannot replay tool calls");
  }
  const { checks, request } = row;
  const actual = toolsOf(request);
  const expected = row.expected_tools;
  if (new Set(actual).size !== actual.length || (expected && new Set(expected).size !== expected.length))
    throw new Error("Duplicate tool name at " + row.id);
  validateChecks(checks, expected ?? actual, 1);
  if (checks.output_schema) compileSchema(checks.output_schema, schemas);
  for (const rule of [...(checks.must_call ?? []), checks.must_call_before])
    if (typeof rule === "object" && rule.args_schema) compileSchema(rule.args_schema, schemas);
  for (const tool of request.tools ?? [])
    if (tool.function.parameters) compileSchema(tool.function.parameters, schemas);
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
    ? { pass: false, stage: "setup", reasons: [...setup.values()] }
    : rules;
  return {
    id: row.id,
    agent_id: row.agent_id,
    protocol: row.protocol,
    pass,
    stage,
    reasons,
    task_id: row.task_id,
    task_passed: row.task_passed,
    replay: row.replay,
    model: request.model,
    reasoning_effort: request.reasoning_effort,
  };
}

// Keep the user input and grading conditions fixed. A candidate can change
// instructions, tool descriptions and intermediate results.
function decisionContract(row: z.infer<typeof checkpoint>): Contract {
  const { messages, tools, stream, stream_options, store, ...fields } = row.request;
  const settings = Object.fromEntries(Object.entries(fields).filter(([key]) => !transport.has(key)));
  return {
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
  const rows = records.parse(input);
  const results = [];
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
        contracts.set(key, { input: pair.expected });
        const pass = isDeepStrictEqual(pair.actual, pair.expected);
        availability.set(key, pair.actual !== undefined);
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
    for (const metric of ["tokens", "output_tokens", "latency_ms"] as const)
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
  return { rows, contracts, reported, results, scores, summary, issues };
}

type Run = ReturnType<typeof grade>;
function compare(before: Run, after: Run) {
  for (const key of new Set([...before.contracts.keys(), ...after.contracts.keys()])) {
    const a = before.contracts.get(key),
      b = after.contracts.get(key);
    if (!a || !b || !isDeepStrictEqual(a.input, b.input))
      throw new Error("Unpaired input or changed check: " + key);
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
      ...Object.fromEntries(
        (Object.keys(from.scores) as (keyof Run["scores"])[]).map((key) => [key, changes(key)]),
      ),
      issues,
    };
  }
  return { baseline: before.summary, improved: diff(before, after), regressed: diff(after, before) };
}

export async function audit(
  store: Store,
  _model: Inference,
  input: unknown,
  {
    save,
    message,
    holdout,
    against,
  }: { save?: string; message?: string; holdout?: boolean; against?: unknown } = {},
) {
  if (against !== undefined && save !== undefined) throw new Error("Cannot save during comparison");
  if (holdout && !save) throw new Error("A holdout requires a checkpoint to save");
  const schemas: SchemaCache = new Map();
  const current = grade(store, input, schemas);
  const comparison = against === undefined ? undefined : compare(grade(store, against, schemas), current);
  const selected = current.rows.find((r) => "id" in r && r.id === save);
  if (save !== undefined && (!selected || !message?.trim()))
    throw new Error('Use --save CHECKPOINT_ID -m "reason" with an existing checkpoint');
  // Do not copy an entire external dataset into SQLite, or represent a task result as a model rule.
  if (selected && "id" in selected) {
    if (selected.protocol) throw new Error("Provider recordings are audit-only");
    if (selected.replay) textInput(selected.request);
    const verdict = current.results.find((r) => r.id === selected.id)!;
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
  const { results, summary } = current;
  const failed = comparison
    ? Object.values(comparison.regressed).some((ids) => ids.length)
    : summary.failed_tasks.length > 0 || results.some((r) => !r.pass || r.task_passed === false);
  return { results, summary, comparison, failed };
}
