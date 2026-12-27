import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { judge } from "../dist/judge.js";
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
