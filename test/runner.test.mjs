import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
const cli = fileURLToPath(new URL("../bin/healer", import.meta.url));
const row = {
  task_id: "order",
  input: { units: 3 },
  expected: { commits: 1, units: 27 },
  decisions: { reply: { agent_id: "support", expected_tools: [], checks: { contains: ["ready"] } } },
};
const runner = String.raw`import {readFileSync, appendFileSync} from 'node:fs';
const sample=JSON.parse(readFileSync(0,"utf8"));
if (Object.keys(sample).sort().join()!=="input,task_id" || process.env.HEALER_OPENAI_API_KEY) process.exit(3);
const {task_id,input}=sample;
appendFileSync('started',task_id+"\n");
const result={actual:{commits:1, units:input.units*9},decisions:{reply:{
 request:{messages:[{role:"user",content:"private question"}]}, response:{content:"ready",calls:[]}
}}};
const mode=process.argv[2];
if(mode==="duplicate") result.actual.commits=2;
if(mode==="missing") delete result.actual.commits;
if(mode==="absent") delete result.decisions;
if(mode==="wrong") result.decisions.reply.response.content="no";
if(mode==="exit") process.exitCode=4;
if(mode==="timeout") setTimeout(()=>{},10000);
if(mode==="invalid") console.log("private bad answer");
if(mode==="self-grade") result.expected={commits:2};
if(mode==="huge") process.stdout.write(" ".repeat(9*1024*1024));
console.error("private stderr");
console.log(JSON.stringify(result));`;
function setup(t) {
  const cwd = mkdtempSync(join(tmpdir(), "healer-run "));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const write = (name, data) => writeFileSync(join(cwd, name), data);
  const data = (rows) => write("tasks.jsonl", rows.map((x) => JSON.stringify(x)).join("\r\n") + "\n");
  const command = (...args) =>
    spawnSync(process.execPath, [cli, ...args], {
      cwd,
      encoding: "utf8",
      timeout: 7000,
      env: { HEALER_BACKEND: "offline", HEALER_OPENAI_API_KEY: "secret-in-parent" },
    });
  const run = (mode, ...options) =>
    command("run", "tasks.jsonl", "--json", ...options, "--", process.execPath, "worker.mjs", mode);
  data([row]);
  write("worker.mjs", runner);
  return { cwd, write, data, command, run };
}
function output(result, status = 0) {
  assert.equal(result.status, status, String(result.error ?? result.stderr) + result.stdout);
  assert.doesNotMatch(result.stdout + result.stderr, /private|secret-in-parent/);
  return JSON.parse(result.stdout);
}

test("one process per task, independent decision and business verdicts, missing evidence fails", (t) => {
  const { cwd, data, run } = setup(t);
  data([row, { ...row, task_id: "second" }]);
  const good = output(run("ok"));
  assert.equal(readFileSync(join(cwd, "started"), "utf8"), "order\nsecond\n");
  assert.equal(good.data.length, 2);
  assert.ok(good.data.every((r) => r.pass && r.task_passed && r.decisions[0].pass));
  for (const mode of ["duplicate", "missing"]) {
    const bad = output(run(mode), 1).data[0];
    assert.equal(bad.decisions[0].pass, true);
    assert.equal(bad.task_passed, false);
    assert.equal(bad.outcomes.find((o) => o.name === "commits").missing, mode === "missing");
  }
  for (const mode of ["wrong", "absent"]) {
    const bad = output(run(mode), 1).data[0];
    assert.equal(bad.task_passed, true);
    assert.equal(bad.decisions[0].pass, false);
  }
});

test("preflight rejects an invalid suite before the first process or evaluator", (t) => {
  const { cwd, write, data, command, run } = setup(t);
  for (const bad of [
    row,
    { task_id: "b", input: 1, expected: {} },
    { ...row, task_id: "b", evaluators: { units: "missing" } },
    { ...row, task_id: "b", evaluators: { absent: "bad" } },
    {
      ...row,
      task_id: "b",
      decisions: { reply: { agent_id: "x", expected_tools: [], checks: { must_call: ["missing"] } } },
    },
  ]) {
    data([row, bad]);
    assert.equal(run("ok").status, 2);
  }
  write("tasks.jsonl", JSON.stringify(row) + "\n{private");
  const bad = run("ok");
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /line 2/);
  assert.doesNotMatch(bad.stderr, /private/);
  data([row]);
  assert.equal(command("run", "tasks.jsonl").status, 2);
  assert.equal(run("ok", "--recorded").status, 2);
  assert.equal(run("ok", "--timeout-ms", "0").status, 2);
  assert.equal(existsSync(join(cwd, "started")), false);
});

test("a valid-looking answer cannot hide an execution, timeout or protocol error", (t) => {
  const { run, command } = setup(t);
  for (const mode of ["exit", "timeout", "invalid", "self-grade", "huge"]) {
    const failed = run(mode, "--timeout-ms", mode === "timeout" ? "150" : "3000");
    assert.equal(failed.status, 2, failed.stderr + failed.stdout);
    assert.match(failed.stderr, /order/);
    assert.doesNotMatch(failed.stdout + failed.stderr, /private|secret-in-parent/);
  }
  assert.equal(command("run", "tasks.jsonl", "--", "./absent").status, 2);
});

test("explicit named module checks work with the runner and audit JSONL", (t) => {
  const { data, write, command, run } = setup(t);
  const task = { ...row, expected: { units: 28 }, evaluators: { units: "near" } };
  data([task]);
  write(
    "check.mjs",
    "export async function near({input,actual,expected}){return {pass: input.units===3 && Math.abs(actual-expected)<=1,score:0.75}}",
  );
  const opts = ["--evaluator", "./check.mjs"];
  const result = output(run("ok", ...opts));
  assert.equal(result.data[0].outcomes[0].score, 0.75);
  data([
    {
      task_id: "order",
      input: task.input,
      outcomes: { units: { expected: 28, actual: 27, evaluator: "near" } },
    },
  ]);
  const report = output(command("audit", "tasks.jsonl", "--json", ...opts));
  assert.equal(report.outcomes[0].score, 0.75);
  assert.equal(command("audit", "tasks.jsonl").status, 2);
});

test("repeat runs fresh workers, preserves unstable tasks and saves compact comparable experiments", (t) => {
  const { cwd, run, write, command, data } = setup(t);
  write(
    "worker.mjs",
    runner.replace(
      "console.log(JSON.stringify(result));",
      `
    const current=readFileSync("started","utf8").trim().split("\\n").length;
    if(mode==="mixed" && current===2) result.actual.commits=2;
    const high=process.env.HEALER_MODEL==="expensive";
    result.usage={tokens:high?1000:100,output_tokens:30,cost_usd:high?0.04:0.01,tool_calls:2};
    console.log(JSON.stringify(result));
  `,
    ),
  );
  const opts = ["--repeat", "3", "--model", "baseline"];
  const before = output(run("mixed", ...opts, "--out", "before.json"), 1);
  assert.equal(before.summary.trials.passed, 2);
  assert.equal(before.summary.consistent.passed, 0);
  assert.equal(before.summary.by_task[0].rate, 2 / 3);
  assert.deepEqual(before.summary.unstable, ["order"]);
  assert.equal(before.summary.usage.tokens.total, 300);
  assert.equal(before.summary.usage.cost_usd.mean, 0.01);
  const file = join(cwd, "before.json");
  const text = readFileSync(file, "utf8");
  assert.doesNotMatch(text, /private|expected|worker.mjs|secret-in-parent|"input"|"actual"/);
  assert.equal(run("ok", "--out", "before.json").status, 2);
  assert.equal(readFileSync(file, "utf8"), text);
  assert.equal(readFileSync(join(cwd, "started"), "utf8").trim().split("\n").length, 3);
  const after = output(run("ok", "--repeat", "3", "--model", "expensive", "--out", "after.json"));
  assert.equal(after.summary.consistent.passed, 1);
  const diff = (...args) => command("compare", "before.json", "after.json", "--json", ...args);
  assert.equal(diff().status, 2);
  const allow = ["--allow-model-change"];
  const improved = output(diff(...allow));
  assert.deepEqual(improved.improved.outcomes, ["order/commits"]);
  assert.deepEqual(improved.improved.trials, ["order"]);
  assert.equal(improved.usage.tokens.change_pct, 900);
  const gate = output(diff(...allow, "--max-increase", "cost_usd=10%", "--max-increase", "tokens=0%"), 1);
  assert.deepEqual(gate.exceeded.sort(), ["cost_usd", "tokens"]);
  assert.equal(diff(...allow, "--max-increase", "not-a-metric=10%").status, 2);
  assert.equal(command("compare", "after.json", "before.json", ...allow).status, 1);
  const corrupt = JSON.parse(text);
  corrupt.data.pop();
  write("corrupt.json", JSON.stringify(corrupt));
  assert.equal(command("compare", "before.json", "corrupt.json").status, 2);
  data([{ ...row, input: { units: 4 } }]);
  output(run("ok", ...opts, "--out", "changed.json"), 1);
  assert.equal(command("compare", "before.json", "changed.json", ...allow).status, 2);
});

test("audit keeps strict pairing and can explicitly gate measured increases", (t) => {
  const { write, command } = setup(t);
  const entry = (model, tokens) =>
    JSON.stringify([
      {
        id: "reply",
        agent_id: "worker",
        request: { model, messages: [{ role: "user", content: "question" }] },
        response: { content: "ok", calls: [], tokens },
        checks: { contains: ["ok"] },
      },
    ]);
  write("base.json", entry("old", 100));
  write("next.json", entry("new", 150));
  const compare = (...args) => command("audit", "next.json", "--against", "base.json", "--json", ...args);
  assert.equal(compare().status, 2);
  const allowed = ["--allow-model-change"];
  assert.equal(output(compare(...allowed)).comparison.usage.tokens.change_pct, 50);
  assert.deepEqual(output(compare(...allowed, "--max-increase", "tokens=25%"), 1).comparison.exceeded, [
    "tokens",
  ]);
  assert.equal(command("audit", "base.json", ...allowed).status, 2);
});

test("recorded suites export per-decision metrics and cannot relabel recorded input via YAML", (t) => {
  const { command, write, cwd } = setup(t);
  const decision = {
    id: "case",
    agent_id: "worker",
    checks: { contains: ["ready"] },
    request: { model: "worker", messages: [{ role: "user", content: "private prompt" }] },
    response: {
      content: "ready private answer",
      calls: [],
      tokens: 30,
      output_tokens: 12,
      cost_usd: 0.25,
      latency_ms: 50,
    },
  };
  write("rows.json", JSON.stringify([decision]));
  assert.equal(command("audit", "rows.json", "--save", "case", "-m", "status").status, 0);
  const result = command("test", "--recorded", "--json", "--out", "recorded.json");
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.summary.consistent.passed, 1);
  assert.equal(report.summary.usage.cost_usd.total, 0.25);
  assert.equal(report.summary.usage.output_tokens.total, 12);
  const saved = readFileSync(join(cwd, "recorded.json"), "utf8");
  assert.doesNotMatch(saved, /private|answer|prompt/);
  assert.equal(JSON.parse(saved).model, "worker");
  assert.equal(command("compare", "recorded.json", "recorded.json").status, 0);
  const file = ".eval/cases/case.yaml";
  write(file, readFileSync(join(cwd, file), "utf8").replace("private prompt", "edited prompt"));
  assert.equal(command("test", "--recorded", "--out", "edited.json").status, 0);
  assert.equal(command("compare", "recorded.json", "edited.json").status, 0);
  write(file, readFileSync(join(cwd, file), "utf8").replace("ready", "another"));
  assert.equal(command("test", "--recorded", "--out", "checks.json").status, 1);
  assert.equal(command("compare", "recorded.json", "checks.json").status, 2);
});

test("experiments preserve distinct masked labels, valid digests and numeric measurements", (t) => {
  const { cwd, run, command, write, data } = setup(t);
  data(["13800000001", "13800000002"].map((task_id) => ({ ...row, task_id })));
  write(
    "worker.mjs",
    runner.replace(
      "console.log(JSON.stringify(result));",
      "result.usage={tokens:13800000003,cost_usd:0}; console.log(JSON.stringify(result));",
    ),
  );
  const result = output(run("ok", "--out", "run.json", "--model", "sk-not-a-real-model"), 1);
  const saved = readFileSync(join(cwd, "run.json"), "utf8");
  assert.doesNotMatch(saved, /1380000000[12]|sk-not-a-real-model|<PHONE>|<TOKEN>/);
  assert.deepEqual(JSON.parse(saved), result);
  assert.equal(result.summary.usage.tokens.mean, 13800000003);
  assert.equal(result.summary.usage.cost_usd.total, 0);
  assert.equal(result.summary.by_task.length, 2);
  const compared = output(command("compare", "run.json", "run.json", "--json"));
  assert.equal(compared.usage.tokens.before, 13800000003);
});

test("unchanged failure rates cannot hide a missing decision or a new safety violation", (t) => {
  const { run, command, write } = setup(t);
  output(run("wrong", "--out", "base.json"), 1);
  output(run("absent", "--out", "lost.json"), 1);
  write(
    "worker.mjs",
    runner.replace('content:"ready",calls:[]', 'content:"no",calls:[{name:"private-name",arguments:"{}"}]'),
  );
  output(run("ok", "--out", "unsafe.json"), 1);
  for (const [file, key] of [
    ["lost", "missing"],
    ["unsafe", "invariant"],
  ]) {
    const comparison = output(command("compare", "base.json", file + ".json", "--json"), 1);
    assert.ok(comparison.regressed.issues.includes("order/reply/" + key));
    assert.deepEqual(comparison.regressed.trials, []);
  }
});

test("invalid destinations reject the suite before its first business action", (t) => {
  const { cwd, run } = setup(t);
  for (const file of ["missing/result.json", "worker.mjs/result.json", "dir/", "worker.mjs"]) {
    assert.equal(run("ok", "--out", file).status, 2);
  }
  assert.equal(existsSync(join(cwd, "started")), false);
});
