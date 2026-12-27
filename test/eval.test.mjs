import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { evaluate, compare } from "agent-healer/eval";

const item = {
  id: "turn",
  agent_id: "cashier",
  task_id: "order",
  request: { model: "llm", messages: [{ role: "user", content: "order 3 boxes" }] },
  response: { content: "ready", calls: [], tokens: 3 },
  checks: { contains: ["ready"] },
};
const count = (n, evaluator) => ({
  task_id: "order",
  outcomes: { units: { expected: 27, actual: n, evaluator } },
});

test("public evaluation and comparison are synchronous by default, immutable and strict", () => {
  const rows = [item, count(27)];
  const copy = structuredClone(rows);
  const result = evaluate(rows);
  assert.equal(result.failed, false);
  const changed = evaluate([item, count(29)]);
  assert.deepEqual(changed.summary.disagreements.decision_pass_task_fail, ["order"]);
  const diff = compare(result, changed);
  assert.equal(diff.failed, true);
  assert.deepEqual(diff.regressed.outcomes, ["order/units"]);
  assert.deepEqual(compare(rows, changed), diff);
  assert.deepEqual(compare(rows, [item, count(29)]), diff);
  assert.equal(compare(changed, rows).failed, false);
  assert.throws(() => compare(rows, [item]), /unpaired/i);
  assert.deepEqual(rows, copy);
  assert.equal(evaluate(rows, { config: { max_tokens: 2 } }).failed, true);
  assert.throws(() => compare(evaluate(rows, { config: { max_tokens: 2 } }), result), /config|policy/i);
  assert.doesNotMatch(JSON.stringify(result), /order 3 boxes|"actual"|"expected"/);
});

test("the public subpath imports without SQLite, a model or an initialized workspace", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "eval-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL("../bin/healer", import.meta.url));
  const env = { HEALER_ROOT: cwd, HEALER_BACKEND: "no-such-backend", PATH: "" };
  const code = 'const {evaluate}=require("agent-healer/eval"); evaluate(' + JSON.stringify([item]) + ");";
  const sdk = spawnSync(process.execPath, ["--no-experimental-sqlite", "-e", code], {
    env,
    encoding: "utf8",
  });
  assert.equal(sdk.status, 0, sdk.stderr);
  writeFileSync(join(cwd, "test.json"), JSON.stringify([item]));
  const cliRun = spawnSync(process.execPath, [cli, "audit", "test.json"], { cwd, env, encoding: "utf8" });
  assert.equal(cliRun.status, 0, cliRun.stderr);
  assert.equal(existsSync(join(cwd, ".eval")), false);
});

test("named evaluators handle sync and async checks without leaking or overriding evidence", async () => {
  const rows = [item, count(27.01, "near")];
  const before = structuredClone(rows);
  let calls = 0;
  const near = async ({ task_id, name, expected, actual }) => {
    calls++;
    assert.equal(task_id, "order");
    assert.equal(name, "units");
    const pass = Math.abs(expected - actual) < 0.02;
    return { pass, score: pass ? 0.9 : 0.1, reason: "Within tolerance?" };
  };
  const opts = { evaluators: { near } };
  const report = await evaluate(rows, opts);
  assert.equal(report.failed, false);
  assert.equal(report.outcomes[0].score, 0.9);
  const missing = await evaluate([item, count(undefined, "near")], opts);
  assert.equal(calls, 1);
  assert.equal(missing.failed, true);
  assert.deepEqual(compare(report, missing).regressed.availability, ["order/units"]);
  const worse = await evaluate([item, count(28, "near")], opts);
  assert.deepEqual(compare(report, worse).regressed.tasks, ["order"]);
  const changedRule = await evaluate(rows, { evaluators: { near: () => ({ pass: false }) } });
  assert.throws(() => compare(report, changedRule), /changed check/i);
  assert.throws(() => compare(report, [item, count(27)]), /changed/i);
  assert.deepEqual(rows, before);
  assert.equal(
    (await evaluate([count(4, "none")], { evaluators: { none: () => ({ pass: false }) } })).failed,
    true,
  );
});

test("editing displayed summaries cannot change subsequent cost gates", () => {
  const before = evaluate([item]);
  const after = evaluate([{ ...item, response: { ...item.response, tokens: 6 } }]);
  before.summary.usage.tokens.mean = 6;
  compare(before, after).candidate.usage.tokens.mean = 3;
  const assessed = compare(before, after, { maxIncrease: { tokens: 10 } });
  assert.deepEqual(assessed.exceeded, ["tokens"]);
  assert.equal(assessed.usage.tokens.change_pct, 100);
});

test("unknown, missing and invalid evaluators never silently pass", async () => {
  assert.throws(() => evaluate([count(27, "missing")]), /evaluator/i);
  await assert.rejects(evaluate([count(27, "constructor")], { evaluators: {} }), /evaluator/i);
  await assert.rejects(evaluate([count(undefined, "unknown")], { evaluators: {} }), /evaluator/i);
  for (const v of [null, true, { pass: "true" }, { pass: true, score: Infinity }, { pass: true, score: -1 }])
    await assert.rejects(evaluate([count(27, "bad")], { evaluators: { bad: () => v } }), /evaluator/i);
  await assert.rejects(
    evaluate([count(27, "bad")], {
      evaluators: {
        bad: () => {
          throw Error("private");
        },
      },
    }),
    (e) => /order\/units/.test(e.message) && !e.message.includes("private"),
  );
});

test("only explicit model comparisons can vary a model, never the input or sampling", () => {
  const before = [item];
  const newModel = { ...item.request, model: "second" };
  const after = [{ ...item, request: newModel }];
  const options = { allowModelChange: true };
  assert.throws(() => compare(before, after), /model|changed/i);
  assert.equal(compare(before, after, options).failed, false);
  for (const changes of [
    { temperature: 0.1 },
    { model: undefined },
    { messages: [{ role: "user", content: "other" }] },
  ]) {
    assert.throws(
      () => compare(before, [{ ...item, request: { ...newModel, ...changes } }], options),
      /model|changed/i,
    );
  }
});

test("compare measures cost, tail latency and missing coverage without inventing zeroes", () => {
  const row = (tokens, latency_ms, cost_usd) => ({
    ...item,
    response: { ...item.response, tokens, latency_ms, cost_usd },
  });
  const before = [row(100, 50, 0)];
  const after = [row(10000, 5000, 1)];
  const plain = compare(before, after);
  assert.equal(plain.failed, false);
  assert.equal(plain.usage.tokens.change_pct, 9900);
  assert.equal(plain.usage.cost_usd.change_pct, null);
  assert.deepEqual(
    compare(before, after, { maxIncrease: { cost_usd: 50, tokens: 20, latency_ms: 20 } }).exceeded.sort(),
    ["cost_usd", "latency_ms", "tokens"],
  );
  assert.equal(compare(before, after, { maxIncrease: { tokens: 9900 } }).failed, false);
  assert.equal(compare(before, after, { maxIncrease: { tokens: 0 } }).failed, true);
  const lost = [row(1, undefined, undefined)];
  assert.equal(compare(before, lost).failed, true);
  assert.throws(() => compare(before, lost, { maxIncrease: { cost_usd: 10 } }), /coverage|measurement/i);
  assert.throws(() => compare(before, after, { maxIncrease: { toknes: 10 } }));
  const many = Array.from({ length: 20 }, (_, i) => ({
    ...row(i === 0 ? undefined : i, i + 1, 0),
    id: "item" + i,
  }));
  const usage = evaluate(many).summary.usage;
  assert.equal(usage.tokens.measured, 19);
  assert.equal(usage.tokens.mean, 10);
  assert.equal(usage.latency_ms.p95, 19);
  assert.equal(usage.tool_calls.total, 0);
});
