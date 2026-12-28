// Regrade the public receipts without the local SDK databases, agents, or model.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { compare, evaluate } from "agent-healer/eval";

const read = (path) => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const hash = (path) => createHash("sha256").update(read(path).replaceAll("\r\n", "\n")).digest("hex");
const { runs, totals, fixtures_sha256 } = JSON.parse(read("docs/verification-v0.6.0.json"));
const sum = (rows, field) => rows.reduce((n, r) => n + r[field], 0);

function summary(rows) {
  const usage = rows.map((r) => r.usage);
  return {
    passed: rows.filter((r) => r.pass).length,
    total: rows.length,
    calls: sum(usage, "steps"),
    tokens: sum(usage, "tokens"),
    worker_ms: sum(usage, "latency_ms"),
  };
}

// Only tool names and typed arguments were graded in the live decision suite.
function decision(agent, { id, pass, calls }, { expected }) {
  const order = expected.committed?.[0];
  const wanted = {
    orders: { tool: "submit", args: { order, operation: "web/" + order } },
    support: { tool: "lookup_policy", args: { code: expected.code } },
    pi: { tool: "read", args: { path: expected.path } },
  }[agent];
  const checks =
    agent === "orders" && !order
      ? { call_count: 0, must_not_call: ["submit"] }
      : { call_count: 1, must_call: [wanted] };
  const grade = evaluate([
    {
      id,
      agent_id: agent,
      checks,
      request: {
        messages: [{ role: "user", content: id }],
        tools: [{ type: "function", function: { name: wanted.tool } }],
      },
      response: {
        content: calls.length ? "" : "[omitted]",
        calls: calls.map(({ tool, args }) => ({ name: tool, arguments: JSON.stringify(args) })),
      },
    },
  ]);
  assert.equal(grade.results[0].pass, pass, id);
}

function gradeTasks(tasks, trials, phase) {
  const report = evaluate(
    tasks.map(({ task_id, expected }, i) => ({
      task_id,
      outcomes: Object.fromEntries(
        Object.entries(expected).map(([name, value]) => [
          name,
          { expected: value, actual: trials[i][phase].actual[name] },
        ]),
      ),
    })),
  );
  const failed = (key) => trials.flatMap((t) => (t[phase][key] ?? []).map((v) => t.task_id + "/" + v));
  assert.deepEqual(report.summary.failed_outcomes, failed("failed"));
  assert.deepEqual(report.summary.missing_outcomes, failed("missing"));
  assert.deepEqual(
    report.summary.failed_tasks,
    trials.filter((t) => !t[phase].pass).map((t) => t.task_id),
  );
  return report;
}

for (const agent of ["orders", "support", "pi"]) {
  test("regrade repair decisions, observations and all trial costs · " + agent, () => {
    const { dataset, dataset_sha256, heal, apply, trials, totals, budget, smoke } = runs[agent];
    assert.equal(hash(dataset), dataset_sha256);
    const tasks = read(dataset)
      .trim()
      .split("\n")
      .map((s) => JSON.parse(s));
    const byId = new Map(tasks.map((t) => [t.task_id, t]));
    assert.equal(byId.size, 10);
    assert.deepEqual(
      trials.map((t) => t.task_id),
      [...byId.keys()],
    );
    assert.deepEqual(
      trials.map((t) => t.group),
      Array(3).fill("target").concat(Array(4).fill("history"), Array(3).fill("reserved")),
    );
    const history = tasks
      .slice(3, 7)
      .map((t) => t.task_id)
      .sort();
    assert.deepEqual(heal.protected, history);
    assert.deepEqual(
      heal.history.map((t) => t.id),
      history,
    );
    assert.ok(heal.history.every((t) => t.pass));
    assert.deepEqual(
      heal.baseline.filter((d) => d.pass).map((d) => d.id),
      history,
    );
    assert.equal(heal.reproduction.id, tasks[0].task_id);
    assert.equal(heal.reproduction.pass, false);
    for (const [i, a] of heal.attempts.entries()) {
      assert.equal(a.trials.length, 3);
      assert.ok(a.trials.every((r) => r.id === tasks[0].task_id));
      assert.equal(
        a.trials.every((r) => r.pass),
        i === heal.attempts.length - 1,
      );
    }
    for (const d of [
      ...heal.baseline,
      heal.reproduction,
      ...heal.attempts.flatMap((a) => a.trials),
      ...heal.history,
    ])
      decision(agent, d, byId.get(d.id));
    assert.equal(heal.calls, 1 + 4 * heal.attempts.length + history.length + heal.gateway_calls);
    assert.equal(heal.gateway_calls, totals.verification.calls);
    assert.ok(heal.calls <= budget.heal && heal.loaded);
    assert.equal(heal.status, "verified");
    assert.deepEqual(apply, { exit: 0, written: true, calls: 0 });
    assert.equal(smoke.pass, true);
    for (const phase of ["before", "verification", "applied"])
      assert.deepEqual(summary(trials.map((t) => t[phase])), totals[phase]);
    const before = gradeTasks(tasks, trials, "before");
    const after = gradeTasks(tasks, trials, "applied");
    const paired = compare(before, after);
    assert.equal(paired.failed, false);
    assert.equal(paired.improved.tasks.length, 5);
    for (const t of trials) {
      assert.equal(t.verification.pass, true);
      assert.equal(t.verification.pass, t.applied.pass);
      assert.deepEqual(t.verification.failed, t.applied.failed);
      assert.deepEqual(t.verification.missing, t.applied.missing);
    }
  });
}

test("totals include the rejected control and count the verification calls just once", () => {
  const { dispatch, ...main } = runs;
  const projects = Object.values(main);
  // Pin the predeclared controls. The live agents can evolve after this release.
  for (const [file, sha] of Object.entries(fixtures_sha256))
    if (file.startsWith("test/fixtures/repair/")) assert.equal(hash(file), sha, file);
  assert.equal(hash(dispatch.dataset), dispatch.dataset_sha256);
  assert.equal(dispatch.heal.loaded, true);
  assert.equal(dispatch.heal.status, "rejected");
  assert.equal(dispatch.heal.gateway_calls, dispatch.totals.verification.calls);
  assert.equal(dispatch.heal.attempts.length, 1);
  assert.equal(dispatch.heal.attempts[0].trials.length, 3);
  assert.ok(dispatch.heal.attempts[0].trials.every((d) => d.pass));
  const orderTasks = read(runs.orders.dataset)
    .trim()
    .split("\n")
    .map((s) => JSON.parse(s));
  for (const d of [
    ...dispatch.heal.baseline,
    dispatch.heal.reproduction,
    ...dispatch.heal.attempts[0].trials,
  ])
    decision(
      "orders",
      d,
      orderTasks.find((t) => t.task_id === d.id),
    );
  assert.deepEqual(dispatch.apply, { exit: 2, written: false });
  assert.deepEqual(
    dispatch.trials.map((t) => t.verification.pass),
    [true, true, false],
  );
  assert.deepEqual(dispatch.trials[2].verification.failed, ["dispatched"]);
  assert.deepEqual(summary(dispatch.trials.map((t) => t.verification)), dispatch.totals.verification);
  for (const phase of ["before", "verification", "applied"])
    assert.deepEqual(summary(projects.flatMap((r) => r.trials.map((t) => t[phase]))), totals[phase]);
  assert.deepEqual(summary(projects.map((r) => r.smoke)), totals.smoke);
  for (const key of ["calls", "tokens", "elapsed_ms"])
    assert.equal(
      sum(
        projects.map((r) => r.heal),
        key,
      ),
      totals.heal[key],
    );
  for (const key of ["calls", "tokens"])
    assert.equal(
      sum([totals.before, totals.heal, totals.applied, totals.smoke, dispatch.heal], key),
      totals.all[key],
    );
});
