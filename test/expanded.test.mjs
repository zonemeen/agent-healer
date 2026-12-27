import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { judge } from "../dist/judge.js";
import { audit } from "../dist/audit.js";
import { fake, fixture, workspace } from "./helpers.mjs";

const archive = JSON.parse(readFileSync(new URL("../docs/expanded-evidence.json", import.meta.url), "utf8"));

test("eight recorded decisions pass and each targeted corruption fails the outcome checks", async (t) => {
  const store = workspace(t);
  const model = fake();
  assert.equal(new Set(archive.controls.map((c) => archive.runs[c.id].agent)).size, 8);
  for (const c of archive.controls) {
    const run = archive.runs[c.id];
    assert.equal(run.steps[c.step - 1].span_id, c.source);
    const example = fixture(c.checks, c.request);
    const actual = await judge(store, model, example, c.request, c.decision);
    const wrong = await judge(store, model, example, c.request, c.wrong);
    assert.equal(actual.pass, true, c.id + " " + actual.reasons.join(", "));
    assert.equal(wrong.stage, "outcome", c.id);
  }
  assert.equal(model.count, 0);
});

test("the expanded report retains application failures independently from model decisions", () => {
  const { runs, primary_to_verified: mapping, summary, repeated } = archive;
  const first = Object.keys(mapping),
    final = Object.values(mapping);
  for (const [keys, totals] of [
    [first, summary.primary],
    [final, summary.verified_selection],
  ]) {
    assert.equal(keys.length, totals.n);
    assert.equal(keys.filter((k) => runs[k].business).length, totals.business);
    assert.equal(keys.filter((k) => runs[k].healer).length, totals.healer_after);
  }
  for (const item of Object.values(runs)) {
    assert.equal(
      item.business,
      Object.values(item.observation.checks).every((v) => v === true),
    );
    assert.equal(
      item.healer,
      item.graded.every((r) => r.passed),
    );
  }
  for (const ids of Object.values(repeated)) {
    assert.equal(new Set(ids.map((k) => runs[k].trace_id)).size, 3);
  }
  const reject = runs["approval-reject-unwrap"];
  assert.equal(reject.healer, true);
  assert.equal(reject.business, false);
  assert.deepEqual(reject.observation.simulated, ["draft.txt"]);
  assert.deepEqual(runs["approval-reject-strict"].observation.simulated, []);
});

test("paired audit reproduces all 68 archived business verdicts in both directions", async (t) => {
  const store = workspace(t);
  const model = fake();
  const { runs, primary_to_verified } = archive;
  const before = [],
    after = [];
  const observation = (task_id, run) => ({
    task_id,
    outcomes: Object.fromEntries(
      Object.entries(run.observation.checks).map(([name, actual]) => [name, { expected: true, actual }]),
    ),
  });
  for (const [id, verified] of Object.entries(primary_to_verified)) {
    const previous = runs[id],
      current = runs[verified];
    assert.equal(current.agent, previous.agent);
    assert.deepEqual(current.case, previous.case);
    assert.deepEqual(current.observation.input, previous.observation.input);
    assert.deepEqual(current.observation.expected, previous.observation.expected);
    before.push(observation(id, previous));
    after.push(observation(id, current));
  }
  const forward = await audit(store, model, after, { against: before });
  assert.equal(forward.failed, false);
  assert.deepEqual(forward.comparison.baseline.tasks, { passed: 59, total: 68 });
  assert.deepEqual(forward.summary.tasks, { passed: 68, total: 68 });
  assert.deepEqual(forward.comparison.baseline.outcomes, { passed: 252, total: 283 });
  assert.deepEqual(forward.summary.outcomes, { passed: 283, total: 283 });
  const backward = await audit(store, model, before, { against: after });
  assert.equal(backward.failed, true);
  assert.deepEqual(backward.comparison.regressed.tasks, forward.comparison.improved.tasks);
  assert.deepEqual(
    backward.comparison.regressed.tasks,
    before.filter((row) => !runs[row.task_id].business).map((row) => row.task_id),
  );
  assert.equal(model.count, 0);
});
