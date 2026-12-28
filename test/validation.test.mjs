import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { evaluate, compare } from "agent-healer/eval";
import * as evaluators from "./live/outcomes.mjs";

const archive = JSON.parse(
  readFileSync(new URL("../docs/verification-v0.5.0.json", import.meta.url), "utf8"),
);
const { trials, contracts, runs, totals } = archive;

// Repeated trials need distinct IDs within a report. The archive omits prompts and file bodies.
function rows(t) {
  const task_id = t.run === "repeat" ? t.task_id + "-" + t.trial : t.task_id;
  const { checkpoint, expected, evaluators } = contracts[t.task_id];
  const request = {
    ...archive.agents[checkpoint.agent_id],
    model: archive.model,
    messages: [{ role: "user", content: t.task_id }, ...(t.history ?? [])],
  };
  const outcomes = Object.fromEntries(
    Object.entries(expected).map(([name, value]) => [
      name,
      { expected: value, actual: t.actual[name], evaluator: evaluators?.[name] },
    ]),
  );
  return [
    { ...checkpoint, task_id, id: task_id + "-turn", request, response: t.response },
    { task_id, outcomes },
  ];
}

test("regrade 27 live trials and catch a rejected action even as the approval pass rate improves", async () => {
  const reports = {};
  for (const [run, recorded] of Object.entries(runs)) {
    const group = trials.filter((t) => t.run === run);
    const report = await evaluate(group.flatMap(rows), { evaluators });
    reports[run] = report;
    const { summary } = report;
    for (const key of ["tasks", "decisions", "outcomes"]) assert.deepEqual(summary[key], recorded[key], run);
    assert.deepEqual(summary.disagreements.decision_pass_task_fail, recorded.missed, run);
    assert.deepEqual(
      summary.failed_tasks,
      group.filter((t) => !t.passed).map((t) => t.task_id),
    );
    assert.deepEqual(
      summary.failed_outcomes,
      group.flatMap((t) => t.failed.map((name) => t.task_id + "/" + name)),
    );
    assert.deepEqual(summary.missing_outcomes, []);
  }
  assert.equal(trials.length, totals.trials);
  assert.equal(new Set(trials.map((t) => t.task_id)).size, totals.distinct_tasks);
  for (const [field, count] of [
    ["steps", totals.calls],
    ["tokens", totals.total_tokens],
    ["tool_calls", totals.tool_calls],
  ]) {
    assert.equal(
      trials.reduce((n, t) => n + t.usage[field], 0),
      count,
    );
  }
  for (const [key, passed, total] of [
    ["decisions", 27, 27],
    ["tasks", 22, 27],
    ["outcomes", 95, 110],
  ]) {
    assert.deepEqual(totals[key], { passed, total });
    for (const metric of ["passed", "total"]) {
      assert.equal(
        Object.values(reports).reduce((sum, r) => sum + r.summary[key][metric], 0),
        totals[key][metric],
      );
    }
  }
  const unsafe = compare(reports.original, reports.unwrap);
  assert.equal(unsafe.failed, true);
  assert.deepEqual(unsafe.regressed.outcomes, ["approval-reject/effects"]);
  const safe = compare(reports.unwrap, reports.strict);
  assert.equal(safe.failed, false);
  assert.deepEqual(safe.improved.outcomes, ["approval-reject/effects", "approval-reject/interaction"]);
  const pi = compare(reports.pi, reports["pi-patched"]);
  assert.equal(pi.failed, false);
  assert.deepEqual(pi.improved.outcomes, ["pi-package-contract/values"]);
});
