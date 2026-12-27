import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { checksSchema, decisionSchema, id, request, toolsOf, type Inference } from "./protocol.js";
import { textInput } from "./model.js";
import { compileSchema, judge } from "./judge.js";
import { buildCase, validateChecks } from "./cases.js";
import { clean, scrub } from "./privacy.js";
import type { Store } from "./store.js";

// One checkpoint per row. The caller's task verdict may describe a much larger workflow.
const checkpoint = z.strictObject({
  id,
  agent_id: id,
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

export async function audit(store: Store, model: Inference, input: unknown, save?: string, message?: string) {
  const rows = z.array(checkpoint).min(1).parse(input);
  if (new Set(rows.map((r) => r.id)).size !== rows.length) throw new Error("Duplicate checkpoint id");
  const selected = rows.find((r) => r.id === save);
  if (save !== undefined && (!selected || !message?.trim()))
    throw new Error('Use --save CHECKPOINT_ID -m "reason" with an existing checkpoint');
  const results = [];
  const tasks = new Map<string, boolean>();
  for (const row of rows) {
    if (row.task_id && row.task_passed !== undefined) {
      if (tasks.has(row.task_id) && tasks.get(row.task_id) !== row.task_passed)
        throw new Error("Conflicting task results for " + row.task_id);
      tasks.set(row.task_id, row.task_passed);
    }
    if (row.replay) {
      textInput(row.request, row === selected);
      if (row.response.calls.length) throw new Error("codex-text cannot replay tool calls");
    }
    const { checks, request } = row;
    const actual = toolsOf(request);
    const expected = row.expected_tools;
    if (new Set(actual).size !== actual.length || (expected && new Set(expected).size !== expected.length))
      throw new Error("Duplicate tool name at " + row.id);
    validateChecks(checks, expected ?? actual, 1);
    if (checks.output_schema) compileSchema(checks.output_schema);
    for (const rule of [...(checks.must_call ?? []), checks.must_call_before])
      if (typeof rule === "object" && rule.args_schema) compileSchema(rule.args_schema);
    for (const tool of request.tools ?? [])
      if (tool.function.parameters) compileSchema(tool.function.parameters);
    // A missing or unexpected tool must be fixed by the host before grading the model.
    const setup = expected
      ? [
          ...expected.filter((t) => !actual.includes(t)).map((t) => "Missing tool: " + t),
          ...actual.filter((t) => !expected.includes(t)).map((t) => "Unexpected tool: " + t),
        ]
      : [];
    const { pass, stage, reasons } = setup.length
      ? { pass: false, stage: "setup", reasons: setup }
      : await judge(store, model, row, request, row.response);
    results.push({
      id: row.id,
      agent_id: row.agent_id,
      pass,
      stage,
      reasons,
      task_id: row.task_id,
      task_passed: row.task_passed,
      replay: row.replay,
      model: request.model,
      reasoning_effort: request.reasoning_effort,
    });
  }
  // Do not copy an entire external dataset into SQLite, or represent a task result as a model rule.
  if (selected) {
    const verdict = results[rows.indexOf(selected)];
    if (verdict.stage === "setup")
      throw new Error("Fix the tool configuration and capture a new request before saving.");
    const safe = checkpoint.parse(scrub(selected, store.root));
    const { agent_id, request, response, id, checks, task_id } = safe;
    if (request.messages.some((m) => m.content != null && typeof m.content !== "string"))
      throw new Error("Saving an audit checkpoint requires text messages");
    // Distinct sensitive values can collapse to the same placeholder.
    const recorded = await judge(store, model, safe, request, response);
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
    store.saveCase(c);
    store.saveSpan(span);
  }
  return { results, tasks };
}
