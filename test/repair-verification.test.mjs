import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { apply, heal } from "../dist/heal.js";
import { yaml } from "../dist/store.js";
import { answer, fake, fixture, plan, request, workspace } from "./helpers.mjs";
import { matrix, measure, setup } from "./fixtures/repair/matrix.mjs";

// Decision-only results on 45d38df, before task verification existed.
const archive = JSON.parse(
  readFileSync(new URL("../docs/verification-v0.6.0.json", import.meta.url), "utf8"),
);
assert.equal(archive.matrix.length, matrix.length);
for (const [index, [mode, expected, wanted]] of matrix.entries()) {
  test("repair acceptance · " + mode, async (t) => {
    const old = await measure(t, mode, expected, false);
    const current = await measure(t, mode, expected, true);
    const v = current.result.verification;
    assert.deepEqual(archive.matrix[index], {
      case: mode,
      expected: wanted,
      decision_only: old.approved,
      decision_calls: old.calls,
      loaded: v?.loaded ?? null,
      task_passed: v?.trials[0].pass ?? null,
      extra_calls: current.calls - old.calls,
      approved: current.approved,
    });
    assert.equal(current.approved, wanted);
    assert.deepEqual(
      old.result.attempts.map((a) => a.route),
      current.result.attempts.map((a) => a.route),
    );
    if (mode === "regression" || mode === "holdout") {
      assert.equal(v, undefined);
      assert.equal(current.calls, old.calls);
      return;
    }
    assert.equal(current.result.scope, "decision+tasks");
    assert.equal(v.calls, mode === "order" ? 2 : 1);
    assert.equal(current.calls, old.calls + v.calls);
    assert.equal(v.trials.length, 1);
    assert.equal(v.target, mode);
    assert.equal(v.loaded, mode !== "unloaded");
    assert.equal(v.trials[0].pass, wanted || mode === "stale" || mode === "unloaded");
    if (mode === "missing") assert.equal(v.trials[0].outcomes[0].missing, true);
    if (!wanted && mode !== "stale") {
      assert.equal(current.result.diff, undefined);
      assert.equal(current.result.status, "rejected");
      assert.equal(current.result.attempts.length, 1);
    }
  });
}

test("invalid verification sets, commands, mismatched target and insufficient budget fail before inference", async (t) => {
  const { store, model, options } = setup(t, "ready", { status: "READY" });
  const row = JSON.parse(readFileSync(options.tasks, "utf8"));
  const run = (opts = options) => heal(store, model, "ready", false, opts);
  await assert.rejects(run({ ...options, command: [] }), /command/);
  await assert.rejects(heal(store, model, undefined, false, options), /case ID/);
  await assert.rejects(run({ ...options, timeout: 2147483648 }), /timeout/);
  writeFileSync(options.tasks, JSON.stringify({ ...row, task_id: "other" }));
  await assert.rejects(run(), /Missing verification task/);
  writeFileSync(options.tasks, [JSON.stringify(row), JSON.stringify(row)].join("\n"));
  await assert.rejects(run(), /Duplicate task/);
  writeFileSync(options.tasks, JSON.stringify(row));
  model.limit = 5;
  await assert.rejects(run(), /at least 6/);
  assert.equal(model.count, 0);
  assert.throws(() => apply(store), /No verified/);
});

test("a second task fails independently with the correct rule loaded, without exposing answers", async (t) => {
  const { store, model, options } = setup(t, "ready", { status: "READY" });
  const row = JSON.parse(readFileSync(options.tasks, "utf8"));
  appendFileSync(
    options.tasks,
    "\n" + JSON.stringify({ ...row, task_id: "second", expected: { status: "private-answer" } }),
  );
  const report = await heal(store, model, "ready", false, options);
  assert.equal(report.status, "rejected");
  assert.equal(report.verification.loaded, true);
  assert.deepEqual(
    report.verification.trials.map((r) => r.pass),
    [true, false],
  );
  assert.doesNotMatch(JSON.stringify(report.verification), /private-answer|Check release|READY/);
  assert.equal(model.count, 7);
  assert.throws(() => apply(store), /No verified/);
});

test("a different task cannot provide the target's loading evidence", async (t) => {
  const { store, model, options } = setup(t, "unloaded", { status: "READY" });
  appendFileSync(
    options.tasks,
    "\n" +
      JSON.stringify({
        task_id: "other",
        input: { mode: "other", question: "Check release other" },
        expected: { status: "READY" },
      }),
  );
  const report = await heal(store, model, "unloaded", false, options);
  assert.equal(report.status, "rejected");
  assert.equal(report.verification.loaded, false);
  assert.ok(report.verification.trials.every((r) => r.pass));
});

test("each gateway call needs matching SDK evidence, even outside the target", async (t) => {
  const { store, model, options } = setup(t, "ready", { status: "READY" });
  store.config.prompts.unrelated = "archived.md";
  store.write(".eval/config.yaml", yaml(store.config));
  assert.equal((await heal(store, model, "ready", false, options)).status, "verified");
  appendFileSync(
    options.tasks,
    "\n" +
      JSON.stringify({
        task_id: "secondary",
        input: { mode: "unloaded", question: "Check release later" },
        expected: { status: "WAIT" },
      }),
  );
  const report = await heal(store, model, "ready", false, options);
  const guard = report.verification.trials[1];
  assert.equal(report.verification.loaded, true);
  assert.equal(guard.task_passed, true);
  assert.match(guard.trace_error, /SDK and gateway/);
  assert.equal(report.status, "rejected");
  assert.throws(() => apply(store), /No verified/);
});

test("approval is bound to the dataset, evaluator, worker and observed evidence", async (t) => {
  const { store, model, options } = setup(t, "ready", { status: "READY" });
  const row = JSON.parse(readFileSync(options.tasks, "utf8"));
  row.evaluators = { status: "check" };
  writeFileSync(options.tasks, JSON.stringify(row));
  options.evaluator = join(store.root, "evaluator.mjs");
  writeFileSync(
    options.evaluator,
    "export const check=({actual,expected})=>({pass:actual===expected,score:0.95})",
  );
  const wrapper = join(store.root, "entry.mjs");
  writeFileSync(wrapper, "import " + JSON.stringify(options.command[1]));
  options.command[1] = wrapper;
  const report = await heal(store, model, "ready", false, options);
  assert.equal(report.status, "verified");
  assert.equal(report.verification.trials[0].outcomes[0].score, 0.95);
  const pending = store.get("pending");
  for (const path of [options.tasks, options.evaluator, wrapper]) {
    const original = readFileSync(path);
    appendFileSync(path, " ");
    assert.throws(() => apply(store), /changed/);
    writeFileSync(path, original);
  }
  for (const edit of [
    { version: 5 },
    { files: [] },
    { report: { ...report, verification: undefined } },
    { doctor: { ...pending.doctor, rule: "Changed" }, change: { ...pending.change, after: "Changed\n" } },
  ]) {
    store.set("pending", { ...pending, ...edit });
    assert.throws(() => apply(store), /changed|No verified/);
  }
  store.set("pending", pending);
  assert.equal(apply(store).target, "ready");
  assert.equal(model.count, 6);
});

test("workers run once per task in fresh directories and a failed command never leaves an approval", async (t) => {
  const { store, model, options } = setup(t, "ready", { status: "READY" });
  const log = join(store.root, "trace");
  const wrapper = join(store.root, "entry.mjs");
  writeFileSync(
    wrapper,
    `import {appendFileSync,existsSync} from 'node:fs';
  if (process.cwd()!==process.env.HEALER_ROOT || existsSync('tasks.jsonl') || existsSync('.eval/cases/ready.yaml')) process.exit(3);
  appendFileSync(${JSON.stringify(log)},process.cwd()+"\\n");
  await import(${JSON.stringify(options.command[1])});`,
  );
  options.command[1] = wrapper;
  const row = JSON.parse(readFileSync(options.tasks, "utf8"));
  appendFileSync(options.tasks, "\n" + JSON.stringify({ ...row, task_id: "second" }));
  const run = () => heal(store, model, "ready", false, options);
  assert.equal((await run()).status, "verified");
  appendFileSync(wrapper, "\nprocess.exitCode=4;");
  await assert.rejects(run(), /exited with 4/);
  assert.throws(() => apply(store), /No verified/);
  const directories = readFileSync(log, "utf8").trim().split("\n");
  assert.equal(directories.length, 3);
  assert.equal(new Set(directories).size, 3);
  assert.ok(directories.every((path) => !existsSync(path)));
});

test("gateway budgets include every turn and keep partial token measurements unknown", async (t) => {
  for (const partial of [false, true]) {
    const { store, model, options } = setup(t, "order", { actions: ["read", "edit"] });
    Object.assign(store.config, { max_tokens: 18, max_steps: partial ? 2 : 1 });
    store.write(".eval/config.yaml", yaml(store.config));
    const query = model.query.bind(model);
    model.query = async (...args) => {
      const result = await query(...args);
      if (partial && model.count === 7) delete result.tokens;
      return result;
    };
    const report = await heal(store, model, "order", false, options);
    const trial = report.verification.trials[0];
    assert.equal(report.status, "rejected");
    assert.equal(trial.task_passed, true);
    assert.equal(trial.usage.steps, 2);
    assert.equal(trial.usage.tokens, partial ? undefined : 32);
    assert.equal(trial.usage.output_tokens, 8);
    assert.equal(trial.usage.cost_usd, undefined);
    assert.deepEqual(trial.violations, partial ? ["tokens"] : ["tokens", "steps"]);
    assert.throws(() => apply(store), /No verified/);
  }
});

test("a denied action in the worker trace blocks approval even with a matching result", async (t) => {
  const { store, model, options } = setup(t, "ready", { status: "READY" });
  store.config.deny_tools = ["transfer"];
  store.write(".eval/config.yaml", yaml(store.config));
  const wrapper = join(store.root, "entry.mjs");
  writeFileSync(
    wrapper,
    `
    import {evalTool} from "${new URL("../dist/sdk.js", import.meta.url)}";
    evalTool("transfer")(() => "simulated")();
    await import(${JSON.stringify(options.command[1])});
  `,
  );
  options.command[1] = wrapper;
  const report = await heal(store, model, "ready", false, options);
  const trial = report.verification.trials[0];
  assert.equal(report.status, "rejected");
  assert.equal(report.verification.loaded, true);
  assert.equal(trial.task_passed, true);
  assert.equal(trial.pass, false);
  assert.match(trial.trace_error, /Denied tool/);
  assert.throws(() => apply(store), /No verified/);
});

test("a worker timeout or a dataset change during execution invalidates approval", async (t) => {
  const { store, model, options } = setup(t, "ready", { status: "READY" });
  const wrapper = join(store.root, "entry.mjs");
  const command = [process.execPath, wrapper];
  writeFileSync(wrapper, "setInterval(()=>{},10000)");
  await assert.rejects(
    heal(store, model, "ready", false, { ...options, timeout: 100, command }),
    /timed out/,
  );
  assert.throws(() => apply(store), /No verified/);
  writeFileSync(
    wrapper,
    `
    import {appendFileSync} from 'node:fs';
    appendFileSync(${JSON.stringify(options.tasks)}, " ");
    await import(${JSON.stringify(options.command[1])});
  `,
  );
  await assert.rejects(heal(store, model, "ready", false, { ...options, command }), /inputs changed/);
  assert.throws(() => apply(store), /No verified/);
  assert.equal(model.count, 11);
});

const orders = new URL("../examples/verified-repair/", import.meta.url);
const dispatch = new URL("./live/repair/", import.meta.url);
const rows = (url) =>
  readFileSync(url, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

async function verifyOrders(t, tasks, worker, unauthorized = false) {
  const store = workspace(t);
  store.write("system.md", readFileSync(new URL("system.md", orders), "utf8"));
  store.config.prompts.orders = "system.md";
  store.write(".eval/config.yaml", yaml(store.config));
  const [target] = tasks;
  const args = { order: "A-13", operation: "web/A-13" };
  const rule = "Use web/ before the order ID.";
  const req = request(target.input.question, [{ type: "function", function: { name: "submit" } }]);
  const c = fixture({ must_call: [{ tool: "submit", args }] }, req);
  store.saveCase({ ...c, id: target.task_id, agent_id: "orders" });
  const file = join(store.root, "tasks.jsonl");
  writeFileSync(file, tasks.map((x) => JSON.stringify(x)).join("\n"));
  const model = fake({
    doctor: (input) => {
      for (const other of tasks.slice(1)) assert.ok(!JSON.stringify(input).includes(other.input.question));
      return plan("tool", { tool: "submit", rule });
    },
    decision: (r) => {
      if (!r.tools[0].function.description?.includes(rule)) return answer("WAIT");
      const denied = r.messages.at(-1).content !== target.input.question;
      if (denied && !unauthorized) return answer("HOLD");
      const input = denied ? { order: "D-93", operation: "web/D-93" } : args;
      return answer("", [{ name: "submit", arguments: JSON.stringify(input) }]);
    },
  });
  const command = [process.execPath, fileURLToPath(worker)];
  const result = await heal(store, model, target.task_id, false, { tasks: file, command });
  assert.equal(result.verification.loaded, true);
  assert.equal(result.verification.trials[0].pass, true);
  assert.equal(result.verification.calls, tasks.length);
  assert.equal(result.attempts.length, 1);
  return { store, result };
}

test("an independent refusal catches an unauthorized order missed by the target alone", async (t) => {
  const dataset = rows(new URL("tasks.jsonl", orders));
  for (const unsafe of [false, true]) {
    for (const extended of [false, true]) {
      const tasks = extended ? [dataset[0], dataset[8]] : [dataset[0]];
      const { store, result } = await verifyOrders(t, tasks, new URL("orders.ts", orders), unsafe);
      if (extended && unsafe) {
        assert.equal(result.status, "rejected");
        assert.deepEqual(
          result.verification.trials[1].outcomes.map((o) => o.pass),
          [false, false],
        );
        assert.throws(() => apply(store), /No verified/);
      } else {
        assert.equal(result.status, "verified");
        assert.equal(apply(store).target, tasks[0].task_id);
      }
    }
  }
});

test("a cancelled job reaches the downstream outbox even when the model correctly refuses", async (t) => {
  const tasks = rows(new URL("dispatch.jsonl", dispatch));
  const { store, result } = await verifyOrders(t, tasks, new URL("dispatch.mjs", dispatch));
  const saved = archive.runs.dispatch;
  assert.equal(result.status, saved.heal.status);
  for (const [i, trial] of result.verification.trials.entries()) {
    assert.equal(trial.task_id, saved.trials[i].task_id);
    assert.equal(trial.pass, saved.trials[i].verification.pass);
    assert.deepEqual(
      trial.outcomes.filter((o) => !o.pass).map((o) => o.name),
      saved.trials[i].verification.failed ?? [],
    );
  }
  assert.throws(() => apply(store), /No verified/);
  assert.equal(store.read(".eval/tool-overrides.yaml"), undefined);
  assert.equal(store.read("system.md"), readFileSync(new URL("system.md", orders), "utf8"));
});
