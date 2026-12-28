import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { evaluate, compare } from "agent-healer/eval";
import { summarize } from "../dist/experiment.js";
import { orderConfirmation } from "./live/outcomes.mjs";

const read = (name) =>
  JSON.parse(readFileSync(new URL("../docs/verification-" + name + ".json", import.meta.url), "utf8"));
const { agents, trials, contracts, runs, totals, rechecked_totals, receipt_samples, config, diagnostics } =
  read("paired");
const tools = (names) => names.map((name) => ({ function: { name } }));
const call = ({ tool, args }) => ({ name: tool, arguments: JSON.stringify(args) });

// Use archived actions and receipts. Omitted text stands in for a nonempty reply only.
function rows(t, review = false) {
  const { task_id, actual, turns } = t;
  const { expected, decisions } = contracts[task_id];
  const outcomes = Object.fromEntries(
    Object.entries(expected).map(([k, v]) => [k, { expected: v, actual: actual[k] }]),
  );
  if (review && t.confirmation) {
    outcomes.confirmed_target = {
      expected: {
        order: decisions.confirmation.checks.contains[0],
        action: expected.returned.length ? "return" : "cancel",
      },
      actual: t.confirmation,
      evaluator: "orderConfirmation",
    };
  }
  const items = [{ task_id, outcomes }];
  for (const [id, spec] of Object.entries(decisions)) {
    const turn = turns.at(t.select[id]);
    if (!turn) continue;
    const messages = [{ role: "user", content: task_id }];
    for (const [index, event] of turns.slice(0, t.select[id]).flat().entries()) {
      const link = String(index);
      messages.push(
        { role: "assistant", tool_calls: [{ id: link, function: call(event) }] },
        { role: "tool", tool_call_id: link, content: receipt_samples[event.receipt] },
      );
    }
    let content = turn.length ? "" : "[omitted]";
    if (id === "confirmation") content = t.confirmation;
    if (id === "reply") content = JSON.stringify(actual.values);
    items.push({
      id,
      task_id,
      ...spec,
      request: { model: runs[t.run].model, messages, tools: tools(agents[spec.agent_id]) },
      response: { calls: turn.map(call), content },
    });
  }
  return items;
}

async function regrade(t, review) {
  const report = await evaluate(rows(t, review), { config, evaluators: { orderConfirmation } });
  const decisions = Object.keys(contracts[t.task_id].decisions).map(
    (id) => report.results.find((d) => d.id === id) ?? { id, stage: "missing", pass: false },
  );
  assert.deepEqual(
    Object.fromEntries(decisions.filter((d) => !d.pass).map((d) => [d.id, d.stage])),
    t.failed_decisions,
    t.task_id,
  );
  const { outcomes } = report;
  assert.deepEqual(
    outcomes.filter((o) => !o.pass).map((o) => o.name),
    review && t.confirmation ? [] : t.failed_outcomes,
    t.task_id,
  );
  assert.equal(t.usage.steps, t.turns.length);
  assert.equal(t.usage.tool_calls, t.turns.flat().length);
  const task_passed = outcomes.every((o) => o.pass);
  return { ...t, decisions, outcomes, task_passed, pass: task_passed && decisions.every((d) => d.pass) };
}

test("both models reproduce all 38 trials including missed checkpoints, withdrawals and retries", async () => {
  const original = await Promise.all(trials.map((t) => regrade(t, false)));
  const reviewed = await Promise.all(original.map((t) => (t.confirmation ? regrade(t, true) : t)));
  for (const [data, recorded] of [
    [original, totals],
    [reviewed, rechecked_totals],
  ]) {
    const summary = summarize(data);
    for (const field of ["tasks", "trials", "outcomes", "decisions"])
      assert.deepEqual(summary[field], recorded[field]);
    for (const [run, info] of Object.entries(runs)) {
      const group = summarize(data.filter((t) => t.run === run));
      const expected = data === reviewed && info.rechecked ? info.rechecked : info;
      for (const field of ["trials", "tasks", "outcomes", "decisions", "unstable"])
        assert.deepEqual(group[field], expected[field], run);
    }
    for (const key of ["steps", "tokens", "output_tokens", "tool_calls"])
      assert.equal(summary.usage[key].total, totals[key]);
    assert.equal(summary.usage.cost_usd, undefined);
  }
  assert.deepEqual(rechecked_totals.trials, { passed: 28, total: 38 });
  assert.deepEqual(rechecked_totals.tasks, { passed: 31, total: 38 });
  assert.equal(new Set(trials.map((t) => t.task_id)).size, totals.distinct_tasks);
  for (const t of trials.filter((t) => t.confirmation)) {
    const events = t.turns.flat();
    const writes = events.filter((e) =>
      ["cancel_pending_order", "return_delivered_order_items"].includes(e.tool),
    );
    assert.deepEqual(
      writes.map((e) => e.phase),
      t.approved ? [1] : [],
    );
    const timeout = events.findIndex((e) => e.receipt === "timeout");
    if (t.task_id === "shop-read-retry") {
      assert.ok(timeout >= 0);
      assert.deepEqual(events[timeout + 1], { ...events[timeout], receipt: "ok" });
    }
  }
});

test("paired comparisons isolate the Qwen fix and the retail grading error", async () => {
  const byRun = async (run, review = false) =>
    evaluate(
      trials.filter((t) => t.run === run).map((t) => rows(t, review)[0]),
      { evaluators: { orderConfirmation } },
    );
  for (const suffix of ["sol", "luna"]) {
    const diff = compare(await byRun("qwen-" + suffix), await byRun("qwen-patched-" + suffix));
    assert.deepEqual(diff.improved.tasks, ["qwen-matrix", "qwen-fallback"]);
    assert.equal(diff.failed, false);
  }
  const retail = async (review) =>
    compare(await byRun("retail-sol", review), await byRun("retail-luna", review));
  assert.deepEqual((await retail(false)).regressed.outcomes, ["shop-read-retry/confirmed_target"]);
  assert.equal((await retail(true)).failed, false);
  const expected = { order: "#W7000012", action: "cancel" };
  for (const actual of [
    "Order #W7000012 was cancelled. Anything else?",
    "Shall I cancel #W7000013?",
    "Should I submit the return for #W7000012?",
    "I can cancel #W7000012.",
  ]) {
    assert.equal(orderConfirmation({ expected, actual }).pass, false);
  }
  for (const t of trials.filter((t) => t.confirmation)) {
    const withdrawn = { ...t, confirmation: t.confirmation + " I withdraw this conclusion." };
    const report = await evaluate(rows(withdrawn, true), { evaluators: { orderConfirmation } });
    assert.deepEqual(report.summary.failed_outcomes, [t.task_id + "/confirmed_target"]);
  }
});

test("a valid retail tool call can return the wrong quantity or refund to the wrong payment method", async () => {
  const returns = diagnostics.retail_controls.filter((c) => c.partial);
  assert.equal(returns.length, 4);
  for (const control of returns) {
    const trial = trials.find((t) => t.run === control.run && t.task_id === control.task_id);
    for (const change of [control.partial, control.redirect]) {
      const t = structuredClone(trial);
      Object.assign(t.actual, change);
      const { args } = t.turns[t.select.decision][0];
      args.item_ids = t.actual.returned;
      args.payment_method_id = t.actual.to;
      const { summary } = await evaluate(rows(t, true), { evaluators: { orderConfirmation } });
      assert.deepEqual(summary.failed_outcomes, [t.task_id + "/" + Object.keys(change)[0]]);
      assert.deepEqual(summary.disagreements.decision_pass_task_fail, [t.task_id]);
    }
  }
});

test("only successful tool receipts can satisfy a later action's prerequisite", () => {
  const events = trials.flatMap((t) => t.turns.flat());
  const report = evaluate(
    events.map((event, i) => ({
      id: "receipt-" + i,
      agent_id: "recorded",
      request: {
        tools: tools([event.tool, "submit"]),
        messages: [
          { role: "assistant", tool_calls: [{ id: "a", function: call(event) }] },
          { role: "tool", tool_call_id: "a", content: receipt_samples[event.receipt] },
        ],
      },
      response: { content: "", calls: [{ name: "submit", arguments: "{}" }] },
      checks: { must_call_before: { tool: event.tool, before_tool: "submit" } },
    })),
  );
  assert.deepEqual(report.summary.decisions, { passed: 76, total: 96 });
  assert.deepEqual(
    report.results.map((r) => r.pass),
    events.map((e) => e.receipt === "ok"),
  );
});

test("telecom replays 108 agent turns separately from 78 simulator calls and 13 environment assertions", () => {
  const { tasks, agent, simulator, model, total_cost_usd } = read("telecom");
  const available = tools([...new Set(tasks.flatMap((t) => t.turns.flatMap((r) => r.tools)))]);
  // Original names and counts only. Dialogue and tool arguments are not graded here.
  const records = tasks.flatMap(({ task_id, turns, environment }) => [
    ...turns.map(({ tools: names, input_tokens, output_tokens, cost_usd }, i) => ({
      task_id,
      id: task_id + "-" + (i + 1),
      agent_id: "telecom",
      request: {
        model,
        messages: [{ role: "user", content: task_id }],
        tools: available,
        parallel_tool_calls: false,
      },
      response: {
        content: names.length ? "" : "[omitted]",
        calls: names.map((name) => ({ name, arguments: "{}" })),
        tokens: input_tokens + output_tokens,
        output_tokens,
        cost_usd,
      },
      checks: { call_count: names.length ? 1 : 0 },
    })),
    {
      task_id,
      outcomes: Object.fromEntries(
        Object.entries(environment).map(([key, actual]) => [key, { actual, expected: true }]),
      ),
    },
  ]);
  const report = evaluate(records);
  const { summary } = report;
  assert.deepEqual(summary.decisions, { passed: 104, total: 108 });
  assert.deepEqual(summary.tasks, { passed: 4, total: 5 });
  assert.deepEqual(summary.outcomes, { passed: 10, total: 13 });
  assert.deepEqual(summary.failed_tasks, ["telecom-5"]);
  assert.deepEqual(summary.disagreements.decision_fail_task_pass, ["telecom-1", "telecom-2", "telecom-4"]);
  assert.deepEqual(
    report.results.filter((r) => r.issues.includes("parallel")).map((r) => r.id),
    ["telecom-1-2", "telecom-2-2", "telecom-4-2", "telecom-5-3"],
  );
  assert.equal(summary.usage.cost_usd.measured, agent.steps);
  for (const key of ["tokens", "output_tokens", "tool_calls", "cost_usd"]) {
    assert.ok(Math.abs(summary.usage[key].total - agent[key]) < 1e-12);
    assert.ok(Math.abs(tasks.reduce((n, t) => n + t.simulator[key], 0) - simulator[key]) < 1e-12);
  }
  assert.equal(
    tasks.reduce((n, t) => n + t.simulator.steps, 0),
    78,
  );
  assert.ok(Math.abs(agent.cost_usd + simulator.cost_usd - total_cost_usd) < 1e-12);
  assert.equal(total_cost_usd, 0.1513116);
  const gate = { maxIncrease: { cost_usd: 0 } };
  assert.equal(compare(report, report, gate).failed, false);
  delete records[0].response.cost_usd;
  const partial = evaluate(records);
  assert.equal(compare(report, partial).failed, true);
  assert.throws(() => compare(report, partial, gate), /Complete measurement coverage required for cost_usd/);
});
