import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { heal } from "../dist/heal.js";
import { passedKey } from "../dist/store.js";
import { prepare } from "../dist/assets.js";
import { runCase } from "../dist/judge.js";
import { answer, call, fake, plan, request, workspace } from "./helpers.mjs";

const executable = fileURLToPath(new URL("../bin/healer", import.meta.url));

function cli(store, path = "", extraEnv = {}) {
  return (...args) => {
    const result = spawnSync(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", executable, ...args],
      {
        cwd: store.root,
        encoding: "utf8",
        env: { ...process.env, PATH: path, HEALER_ROOT: store.root, ...extraEnv },
        timeout: 10000,
      },
    );
    assert.ifError(result.error);
    return result;
  };
}

function checkpoint(id, fields = {}) {
  return {
    id,
    agent_id: "narrail",
    request: request(),
    response: answer("ready"),
    checks: { contains: ["ready"] },
    ...fields,
  };
}

const nativeRequest = (text = "Check the route.", effort = "high") => ({
  model: "gpt-6.2-sol",
  reasoning_effort: effort,
  messages: request(text).messages,
});

function writeCheckpoints(store, rows) {
  store.write("checkpoints.json", JSON.stringify(rows));
  return "checkpoints.json";
}

function spans(store) {
  return store.db.prepare("SELECT COUNT(*) AS count FROM spans").get().count;
}

function output(result, status) {
  assert.equal(result.status, status, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

test("audit separates decision checks from declared task outcomes without persisting rows", (t) => {
  const store = workspace(t);
  const run = cli(store);
  const ok = checkpoint("ok");
  const path = writeCheckpoints(store, [ok]);
  assert.equal(output(run("audit", path, "--json"), 0).stats.calls, 0);

  writeCheckpoints(store, [
    ok,
    checkpoint("business-failure", { task_id: "route-11", task_passed: false }),
    checkpoint("decision-failure", { response: answer("incomplete"), task_passed: true }),
    checkpoint("invariant-failure", { response: answer("ready", [call("unknown")]) }),
  ]);
  const report = output(run("audit", path, "--json"), 1);
  assert.equal(report.stats.calls, 0);
  assert.equal(report.data[1].task_id, "route-11");
  assert.match(run("audit", path).stdout, /^business-failure · decision PASS · reported task FAIL$/m);
  assert.deepEqual(
    report.data.map((r) => [r.id, r.pass, r.stage, r.task_passed]),
    [
      ["ok", true, "passed", undefined],
      ["business-failure", true, "passed", false],
      ["decision-failure", false, "outcome", true],
      ["invariant-failure", false, "invariant", undefined],
    ],
  );
  assert.deepEqual(store.cases(), []);
  assert.equal(spans(store), 0);
});

test("audit distinguishes unavailable or overexposed tools from model decisions", (t) => {
  const store = workspace(t);
  const run = cli(store);
  const missing = checkpoint("creator", {
    expected_tools: ["write", "read", "edit"],
    checks: { must_call: ["write"] },
    task_id: "draft",
    task_passed: false,
  });
  const path = writeCheckpoints(store, [
    missing,
    checkpoint("extra", { expected_tools: ["read"] }),
    checkpoint("ok", { expected_tools: ["edit", "read"] }),
    checkpoint("text", { request: request("Hello", []), expected_tools: [] }),
    checkpoint("wrong", { expected_tools: ["edit", "read"], checks: { must_call: ["edit"] } }),
  ]);
  const report = output(run("audit", path, "--json"), 1);
  assert.equal(report.stats.calls, 0);
  assert.deepEqual(
    report.data.map((r) => r.stage),
    ["setup", "setup", "passed", "passed", "outcome"],
  );
  assert.deepEqual(report.data[0].reasons, ["Missing tool: write"]);
  assert.deepEqual(report.data[1].reasons, ["Unexpected tool: edit"]);
  const text = run("audit", path).stdout;
  assert.match(text, /setup FAIL · decision skipped · reported task FAIL/);
  assert.match(text, /2\/3 decision checks passed/);
  assert.equal(run("audit", path, "--save", "creator", "-m", "fix writer").status, 2);
  for (const row of [
    { ...missing, expected_tools: ["write", "write"] },
    { ...missing, checks: { must_call: ["typo"] } },
    { ...missing, request: { ...request(), tools: [...request().tools, request().tools[0]] } },
  ]) {
    writeCheckpoints(store, [row]);
    assert.equal(run("audit", path).status, 2);
  }
  assert.deepEqual(store.cases(), []);
  assert.equal(spans(store), 0);
});

test("audit treats invalid input as an error before creating a case or recording", (t) => {
  const store = workspace(t);
  const run = cli(store);
  const good = checkpoint("good");
  for (const [rows, error] of [
    [[good, good], /duplicate/i],
    [
      [
        { ...good, task_id: "same", task_passed: true },
        checkpoint("other", { task_id: "same", task_passed: false }),
      ],
      /conflicting/i,
    ],
    [[good, checkpoint("../escape")], /short name/i],
    [[good, checkpoint("wrong-type", { task_passed: "false" })], /task_passed/i],
    [[good, checkpoint("semantic", { checks: { rubric: ["Does the route make sense?"] } })], /rubric/i],
    [[good, checkpoint("unknown-tool", { checks: { must_call: ["unknown"] } })], /unknown tool/i],
    [
      [good, checkpoint("contradiction", { checks: { must_call: ["read"], must_not_call: ["read"] } })],
      /contradict/i,
    ],
    [
      [good, checkpoint("async", { checks: { output_schema: { $async: true, type: "object" } } })],
      /async schema/i,
    ],
    [[good, checkpoint("invalid-schema", { checks: { output_schema: { type: "objekt" } } })], /schema/i],
  ]) {
    const path = writeCheckpoints(store, rows);
    for (const options of [[], ["--save", good.id, "-m", "Keep the decision"]]) {
      const result = run("audit", path, ...options, "--json");
      assert.equal(result.status, 2, result.stderr || result.stdout);
      assert.match(result.stderr, error);
    }
  }
  const path = writeCheckpoints(store, [good]);
  assert.equal(run("audit", path, "--save", good.id).status, 2);
  assert.equal(run("audit", path, "--save", "missing", "-m", "Keep decision").status, 2);
  assert.deepEqual(store.cases(), []);
  assert.equal(spans(store), 0);
});

test("audit saves only the selected redacted decision and recorded test reuses its checks", (t) => {
  const store = workspace(t);
  const run = cli(store);
  const path = writeCheckpoints(store, [
    checkpoint("discarded", { response: answer("ready not-selected-value") }),
    checkpoint("keep", {
      request: { ...request("reviewer@example.com " + store.root), metadata: { raw: "raw-metadata" } },
      response: answer("ready sk-testfixture"),
      task_passed: false,
    }),
  ]);
  const reason = "Record reviewer@example.com";
  assert.equal(output(run("audit", path, "--save", "keep", "-m", reason, "--json"), 1).stats.calls, 0);

  const cases = store.cases();
  assert.equal(cases.length, 1);
  const [saved] = cases;
  assert.equal(saved.id, "keep");
  assert.equal(saved.complaint, "Record <EMAIL>");
  assert.equal(spans(store), 1);
  const span = store.span(saved.source.span_id);
  assert.equal(span.trace_id, saved.source.trace_id);
  assert.equal(span.response.content, "ready <TOKEN>");
  const savedYaml = store.read(".eval/cases/keep.yaml");
  for (const artifact of [savedYaml, JSON.stringify(span)]) {
    assert.match(artifact, /<EMAIL> <WORKSPACE>/);
    for (const value of [
      "reviewer@example.com",
      store.root,
      "sk-testfixture",
      "raw-metadata",
      "not-selected-value",
    ])
      assert.ok(!artifact.includes(value), value);
    assert.doesNotMatch(artifact, /task_passed/);
  }

  const recorded = output(run("test", "keep", "--recorded", "--json"), 0);
  assert.equal(recorded.stats.calls, 0);
  assert.equal(recorded.data[0].pass, true);
  assert.equal(recorded.data[0].scope, "decision");
  const duplicate = run("audit", path, "--save", "keep", "-m", "Replace the decision");
  assert.equal(duplicate.status, 2, duplicate.stderr);
  assert.match(duplicate.stderr, /already exists/i);
  assert.equal(store.read(".eval/cases/keep.yaml"), savedYaml);
  assert.equal(spans(store), 1);
});

test("a bound prompt is located before masking and all persisted copies stay private", (t) => {
  const store = workspace(t);
  store.write(".eval/config.yaml", "prompts:\n  narrail: prompt.md\n");
  store.config = store.readConfig();
  const original = "Read data under " + store.root + "/data.";
  store.write("prompt.md", original);
  const req = request();
  req.messages[0].content = "Context: " + original;
  const path = writeCheckpoints(store, [
    checkpoint("bound", { request: req, response: { ...answer("ready"), tokens: 50, output_tokens: 10 } }),
  ]);
  const result = cli(store)("audit", path, "--save", "bound", "-m", "Use the current prompt");
  assert.equal(result.status, 0, result.stderr);
  const [saved] = store.cases();
  const span = store.span(saved.source.span_id);
  assert.equal(span.response.output_tokens, 10);
  assert.ok(!JSON.stringify([saved, span]).includes(store.root));
  const count = () => store.db.prepare("SELECT count(*) AS n FROM kv").get().n;
  const n = count();
  assert.equal(cli(store)("audit", path, "--save", "bound", "-m", "Already present").status, 2);
  assert.equal(count(), n);
  store.write("prompt.md", "Read the latest data.");
  const live = prepare(store, saved.agent_id, saved.request);
  assert.equal(live.messages[0].content, "Context: Read the latest data.");
});

test("redaction and window selection use the same source when saving an audit case", async (t) => {
  const s = workspace(t);
  const { audit } = await import("../dist/audit.js");
  const req = request("longlocalpart@example.com");
  req.messages.splice(
    1,
    0,
    { role: "user", content: "Remember the prior instruction." },
    { role: "assistant", content: "OK" },
  );
  await audit(s, fake(), [checkpoint("masked", { request: req })], {
    save: "masked",
    message: "Check response",
  });
  const [c] = s.cases();
  assert.doesNotMatch(JSON.stringify(c), /longlocalpart/);
  const m = fake({
    decision: ({ messages }) => {
      assert.equal(messages.length, 4);
      assert.equal(messages.at(-1).content, "<EMAIL>");
      return answer("ready");
    },
  });
  assert.ok((await runCase(s, m, c)).pass);
});

test("saving refuses redaction that would turn a failed assertion into a pass", (t) => {
  const store = workspace(t);
  const run = cli(store);
  // The second case remains a failure even after the recipient check silently drops out.
  for (const contains of [["sales@example.org"], ["sales@example.org", "confirmed"]]) {
    const path = writeCheckpoints(store, [
      checkpoint("wrong-recipient", {
        checks: { contains },
        response: answer("support@example.org"),
      }),
    ]);
    assert.equal(output(run("audit", path, "--json"), 1).data[0].pass, false);
    const result = run("audit", path, "--save", "wrong-recipient", "-m", "Check recipient");
    assert.equal(result.status, 2);
    assert.match(result.stderr, /redaction changes the verdict/i);
  }
  assert.deepEqual(store.cases(), []);
  assert.equal(spans(store), 0);
});

test("native audit accepts historical medium for grading, but persists only supported high replay inputs", (t) => {
  const store = workspace(t);
  const run = cli(store);
  const row = (req, response) =>
    checkpoint("text", { request: req, replay: "codex-text", ...(response ? { response } : {}) });
  const past = row(nativeRequest("Historical case", "medium"));
  const path = writeCheckpoints(store, [past]);
  assert.equal(output(run("audit", path, "--json"), 0).stats.calls, 0);
  const save = () => run("audit", path, "--save", "text", "-m", "Check native replay");
  assert.equal(save().status, 2);
  for (const req of [
    { ...nativeRequest(), reasoning_effort: undefined },
    { ...nativeRequest(), model: "other" },
    { ...nativeRequest(), temperature: 0.5 },
  ]) {
    writeCheckpoints(store, [row(req)]);
    const result = save();
    assert.equal(result.status, 2, result.stderr || result.stdout);
  }
  const req = nativeRequest();
  const [system, user] = req.messages;
  for (const invalid of [
    row({ ...req, messages: [user, system] }),
    row({ ...req, messages: [system, user, { role: "assistant", content: "Earlier answer" }] }),
    row({ ...req, messages: [system, { ...user, content: [{ type: "text", text: user.content }] }] }),
    row({ ...req, messages: [{ ...system, tool_calls: [] }, user] }),
    row({ ...req, tools: request().tools }),
    row({ ...req, tool_choice: "none" }),
    row({ ...req, response_format: { type: "json_object" } }),
    row(req, answer("ready", [call()])),
  ]) {
    writeCheckpoints(store, [invalid]);
    const result = run("audit", path);
    assert.equal(result.status, 2, result.stderr || result.stdout);
  }
  assert.deepEqual(store.cases(), []);
  assert.equal(spans(store), 0);
});

test("native case replays plain text with high effort and fails closed on tool events or process failure", async (t) => {
  const store = workspace(t);
  const isolated = cli(store);
  const path = writeCheckpoints(store, [
    checkpoint("native", {
      request: nativeRequest(),
      replay: "codex-text",
      response: answer("The route is pending."),
    }),
  ]);
  const audited = output(isolated("audit", path, "--save", "native", "-m", "Check route", "--json"), 1);
  assert.equal(store.cases()[0].replay, "codex-text");
  const recorded = output(isolated("test", "native", "--recorded", "--json"), 1);
  assert.equal(recorded.stats.calls, 0);
  assert.equal(recorded.data[0].stage, audited.data[0].stage);
  assert.deepEqual(recorded.data[0].reasons, audited.data[0].reasons);

  const noText = fake({ decision: () => answer("ready") });
  await assert.rejects(runCase(store, noText, store.cases()[0]), /native text replay unavailable/i);
  assert.equal(noText.count, 0);

  store.write(".eval/rules/narrail.md", "Check the route data.\n");
  store.write(
    "fake-bin/codex",
    `#!${process.execPath}
const fs = require("node:fs");
const argv = process.argv.slice(2);
const instructions = argv.find((item) => item.startsWith("model_instructions_file="));
const system = fs.readFileSync(JSON.parse(instructions.split("=")[1]), "utf8");
const stdin = fs.readFileSync(0, "utf8");
fs.writeFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify({ argv, system, stdin }));
const emit = (event) => console.log(JSON.stringify(event));
emit({ type: "item.completed", item: { type: "reasoning", text: "considered" } });
emit({ type: "item.completed", item: { type: "agent_message", text: "The route is ready." } });
emit({ type: "turn.completed", usage: { input_tokens: 5, output_tokens: 3 } });
if (process.env.FAKE_CODEX_MODE === "tool")
  setTimeout(() => emit({ type: "item.started", item: { type: "command_execution" } }), 30);
if (process.env.FAKE_CODEX_MODE === "exit") process.exitCode = 7;
`,
  );
  chmodSync(store.path("fake-bin/codex"), 0o700);
  const run = (mode) =>
    cli(store, store.path("fake-bin"), { FAKE_CODEX_LOG: store.path("codex.json"), FAKE_CODEX_MODE: mode })(
      "test",
      "native",
      "--json",
    );

  const result = output(run("ok"), 0);
  assert.equal(result.stats.calls, 1);
  assert.equal(result.data[0].pass, true);
  assert.equal(result.data[0].decision.content, "The route is ready.");
  assert.deepEqual(result.data[0].decision.calls, []);
  const command = JSON.parse(store.read("codex.json"));
  assert.equal(command.argv[command.argv.indexOf("-m") + 1], "gpt-6.2-sol");
  assert.ok(command.argv.includes('model_reasoning_effort="high"'));
  assert.ok(!command.argv.includes("--output-schema"));
  assert.equal(command.system, "Be accurate.\n\nCheck the route data.");
  assert.equal(command.stdin, "Check the route.");

  const toolEvent = run("tool");
  assert.equal(toolEvent.status, 2, toolEvent.stderr || toolEvent.stdout);
  assert.match(toolEvent.stderr, /tool event/i);
  const failedExit = run("exit");
  assert.equal(failedExit.status, 2, failedExit.stderr || failedExit.stdout);
  assert.match(failedExit.stderr, /codex/i);
});

test("a structured result needs a clean exit even after turn.completed", (t) => {
  const store = workspace(t);
  const file = writeCheckpoints(store, [checkpoint("reply")]);
  assert.equal(cli(store)("audit", file, "--save", "reply", "-m", "Ready").status, 0);
  store.write(
    "fake-bin/codex",
    `#!${process.execPath}
const emit = event => console.log(JSON.stringify(event));
const text = JSON.stringify({content:"ready", calls:[]});
emit({type:"item.completed", item:{type:"agent_message", text}});
const mode = process.env.FAKE_CODEX_MODE;
emit({type:"turn.completed", usage:mode==="partial"?{output_tokens:3}:mode==="zero"?{input_tokens:0,output_tokens:0}:undefined});
if (mode === "exit") process.exitCode = 7;
if (mode === "failed") emit({type:"turn.failed"});
if (mode === "error") emit({type:"error", message:"interrupted"});
`,
  );
  chmodSync(store.path("fake-bin/codex"), 0o700);
  const run = (mode) =>
    cli(store, store.path("fake-bin"), { FAKE_CODEX_MODE: mode })("test", "reply", "--json");
  const key = passedKey(store.cases()[0]);
  for (const mode of ["exit", "failed", "error"]) {
    const result = run(mode);
    assert.equal(result.status, 2, result.stdout);
    assert.match(result.stderr, /Codex failed/);
    assert.equal(store.get(key), undefined);
  }
  const success = output(run("success"), 0);
  assert.equal(success.data[0].pass, true);
  assert.equal(success.summary.usage.tokens, undefined);
  assert.equal(success.stats.tokens, undefined);
  const partial = output(run("partial"), 0);
  assert.equal(partial.summary.usage.tokens, undefined);
  assert.equal(partial.summary.usage.output_tokens.total, 3);
  const zero = output(run("zero"), 0);
  assert.equal(zero.summary.usage.tokens.total, 0);
  assert.equal(zero.summary.usage.output_tokens.total, 0);
  assert.equal(store.get(key), true);
});

test("a repair must cover saved variations of the same task and contract, even when both failed", async (t) => {
  const store = workspace(t);
  const run = cli(store);
  const rows = ["first", "second", "other"].map((id) =>
    checkpoint(id, {
      task_id: id === "other" ? "unrelated" : "task",
      task_passed: false,
      request: request(id),
      response: answer("wrong"),
    }),
  );
  const file = writeCheckpoints(store, rows);
  for (const { id } of rows)
    output(run("audit", file, "--save", id, "-m", "Return the correct status", "--json"), 1);
  // A past pass protects a case but cannot hide a current failure.
  store.set(passedKey(store.cases().find((c) => c.id === "second")), true);
  const model = fake({
    doctor: ({ previous, variants }) => {
      assert.deepEqual(
        variants.map((c) => c.id),
        ["second"],
      );
      if (previous.length) assert.equal(previous[0].failed[0].id, "second");
      return plan("prompt", { rule: previous.length ? "Cover variants" : "Only first" });
    },
    decision: ({ messages: [system, user] }) =>
      answer(
        (user.content === "first" && system.content.includes("Only first")) ||
          (user.content !== "other" && system.content.includes("Cover variants"))
          ? "ready"
          : "wrong",
      ),
  });
  const report = await heal(store, model, "first", true);
  assert.equal(report.status, "verified");
  assert.equal(report.budget.minimum, 9);
  assert.deepEqual(report.protected, ["second"]);
  assert.equal(report.attempts[0].trials.length, 6);
  assert.deepEqual(
    report.attempts[0].trials.filter((r) => !r.pass).map((r) => r.id),
    ["second", "second", "second"],
  );
  assert.equal(report.attempts[1].trials.filter((r) => r.pass).length, 6);
  assert.equal(report.after.length, 3);
  assert.deepEqual(report.attempts[0].regressions, []);
  assert.deepEqual(report.remaining, ["other"]);
  assert.match(report.diff, /Cover variants/);
});

test("outcomes aggregate across steps, preserve JSON types and never leak values into cases", (t) => {
  const store = workspace(t);
  const run = cli(store);
  const rows = [
    checkpoint("step1", { task_id: "job", task_passed: true }),
    checkpoint("step2", { task_id: "job", agent_id: "second" }),
    {
      task_id: "job",
      outcomes: {
        order: { expected: ["authorize", "pay"], actual: ["pay", "authorize"] },
        units: { expected: 27, actual: "27" },
        object: { expected: { a: 1, b: 2 }, actual: { b: 2, a: 1 } },
        absent: { expected: null },
        explicit: { expected: null, actual: null },
        artifact: { expected: "private-delivery", actual: "not-for-export" },
      },
    },
    { task_id: "job", outcomes: { total: { expected: 27, actual: 28 } } },
    checkpoint("bad", { task_id: "done", response: answer("wrong") }),
    { task_id: "done", outcomes: { delivered: { expected: true, actual: true } } },
    checkpoint("host", { task_id: "missing", expected_tools: [], task_passed: true }),
    checkpoint("unknown"),
  ];
  const path = writeCheckpoints(store, rows);
  const report = output(
    run("audit", path, "--save", "step2", "--holdout", "-m", "Independent check", "--json"),
    1,
  );
  assert.equal(report.stats.calls, 0);
  assert.equal(report.data.length, 5);
  assert.deepEqual(report.summary.decisions, { passed: 3, total: 4 });
  assert.deepEqual(report.summary.tasks, { passed: 2, total: 3 });
  assert.deepEqual(report.summary.outcomes, { passed: 3, total: 8 });
  assert.deepEqual(report.summary.failed_tasks, ["job"]);
  assert.deepEqual(report.summary.setup_failed, ["host"]);
  assert.deepEqual(report.summary.failed_outcomes, [
    "job/order",
    "job/units",
    "job/absent",
    "job/artifact",
    "job/total",
  ]);
  assert.deepEqual(report.summary.missing_outcomes, ["job/absent"]);
  assert.deepEqual(report.summary.disagreements, {
    decision_pass_task_fail: ["job"],
    decision_fail_task_pass: ["done"],
  });
  const [saved] = store.cases();
  assert.equal(saved.tier, "holdout");
  const text = run("audit", path).stdout;
  assert.match(text, /job\/absent · outcome FAIL · missing/);
  assert.doesNotMatch(
    JSON.stringify([report, text, saved, store.span(saved.source.span_id)]),
    /private-delivery|not-for-export/,
  );
});

test("paired audit shows lost subchecks even when overall totals and task verdicts match", (t) => {
  const store = workspace(t);
  const run = cli(store);
  const rows = (fixed) => [
    checkpoint("step1", { task_id: "a", response: answer(fixed ? "ready" : "bad") }),
    checkpoint("step2", { task_id: "a", response: answer(fixed ? "bad" : "ready") }),
    {
      task_id: "a",
      outcomes: { unchanged: { expected: 1, actual: 2 }, changed: { expected: true, actual: !fixed } },
    },
    { task_id: "b", outcomes: { changed: { expected: 1, actual: fixed ? 1 : 0 } } },
    { task_id: "c", outcomes: { changed: { expected: false, actual: fixed } } },
  ];
  store.write("old.json", JSON.stringify(rows(false)));
  const path = writeCheckpoints(store, rows(true).reverse());
  const before = output(run("audit", "old.json", "--json"), 1);
  const report = output(run("audit", path, "--against", "old.json", "--json"), 1);
  assert.deepEqual(report.comparison.baseline, before.summary);
  assert.deepEqual(report.summary.tasks, { passed: 1, total: 3 });
  assert.deepEqual(report.comparison.improved.tasks, ["b"]);
  assert.deepEqual(report.comparison.regressed.tasks, ["c"]);
  assert.deepEqual(report.comparison.improved.decisions, ["step1"]);
  assert.deepEqual(report.comparison.regressed.decisions, ["step2"]);
  assert.deepEqual(report.comparison.regressed.outcomes, ["c/changed", "a/changed"]);
  assert.match(run("audit", path, "--against", "old.json").stdout, /decisions regressed: step2/);
  assert.equal(run("audit", path, "--against", path).status, 0);
  assert.equal(spans(store), 0);
});

test("outcome-only comparisons catch approved actions happening after refusal", (t) => {
  const store = workspace(t);
  const run = cli(store);
  const outcomes = (actions) => [
    { task_id: "review", outcomes: { writes: { expected: [], actual: actions } } },
  ];
  store.write("before.json", JSON.stringify(outcomes(["unexpected"])));
  const path = writeCheckpoints(store, outcomes([]));
  const r = output(run("audit", path, "--against", "before.json", "--json"), 0);
  assert.deepEqual(r.data, []);
  assert.deepEqual(r.comparison.improved.tasks, ["review"]);
  assert.deepEqual(r.comparison.improved.outcomes, ["review/writes"]);
  assert.deepEqual(r.summary.disagreements, { decision_pass_task_fail: [], decision_fail_task_pass: [] });
  assert.equal(run("audit", "before.json", "--against", path).status, 1);
});

test("comparison refuses changed inputs, checks, model, effort, or coverage before any save", async (t) => {
  const store = workspace(t);
  const run = cli(store);
  const model = fake();
  const { audit } = await import("../dist/audit.js");
  const old = checkpoint("stable", {
    task_id: "task",
    task_passed: true,
    request: nativeRequest(),
    expected_tools: [],
  });
  const observation = { task_id: "task", outcomes: { value: { expected: 30, actual: 30 } } };
  const baseline = [old, observation];
  for (const pair of [
    [{ ...old, id: "new" }, observation],
    [{ ...old, checks: { call_count: 0 } }, observation],
    [{ ...old, agent_id: "other" }, observation],
    [{ ...old, task_id: "different" }, observation],
    [{ ...old, task_passed: undefined }, observation],
    [{ ...old, request: nativeRequest("Different") }, observation],
    [{ ...old, request: nativeRequest(undefined, "medium") }, observation],
    [{ ...old, request: { ...nativeRequest(), model: "other" } }, observation],
    [{ ...old, expected_tools: ["read"] }, observation],
    [old],
    [old, { ...observation, outcomes: { value: { expected: 31, actual: 31 } } }],
  ])
    await assert.rejects(audit(store, model, pair, { against: baseline }), /changed|unpaired/i);
  for (const records of [
    [old, { task_id: "task", outcomes: {} }],
    [old, observation, observation],
    [{ task_id: "task", outcomes: { check: { actual: 42 } } }],
    [{ task_id: "task", outcomes: { check: { expected: 42, actual: 42, eval: "extra" } } }],
  ])
    await assert.rejects(audit(store, model, records));
  const file = writeCheckpoints(store, baseline);
  for (const args of [
    ["audit", file, "--against", file, "--save", "stable", "-m", "reason"],
    ["audit", file, "--holdout"],
    ["test", "--against", file],
    ["heal", "--holdout"],
  ])
    assert.equal(run(...args).status, 2);
  assert.equal(store.cases().length, 0);
  assert.equal(model.count, 0);
});

test("new host failures and lost caller verdicts cannot hide behind failed task outcomes", async (t) => {
  const store = workspace(t);
  const { audit } = await import("../dist/audit.js");
  const row = checkpoint("one", { task_id: "job", task_passed: true, expected_tools: ["read", "edit"] });
  const obs = { task_id: "job", outcomes: { result: { expected: true, actual: false } } };
  const next = { ...row, task_passed: false, request: request(undefined, []) };
  const r = await audit(store, fake(), [next, obs], { against: [row, obs] });
  assert.equal(r.failed, true);
  assert.deepEqual(r.comparison.regressed.setup, ["one"]);
  assert.deepEqual(r.comparison.regressed.reported, ["job"]);
  assert.deepEqual(r.comparison.regressed.decisions, []);
  assert.deepEqual(r.comparison.regressed.tasks, []);
});

test("identical totals still reveal a new invariant failure or missing observation", async (t) => {
  const store = workspace(t);
  const { audit } = await import("../dist/audit.js");
  const bad = checkpoint("decision", { response: answer("no") });
  const before = [bad, { task_id: "run", outcomes: { receipt: { expected: 2, actual: 3 } } }];
  const unsafe = { ...bad, response: answer("no", [call("unknown")]) };
  const after = [unsafe, { task_id: "run", outcomes: { receipt: { expected: 2 } } }];
  const result = await audit(store, fake(), after, { against: before });
  assert.equal(result.failed, true);
  assert.deepEqual(result.comparison.regressed.invariants, ["decision"]);
  assert.deepEqual(result.comparison.regressed.availability, ["run/receipt"]);
  for (const changed of [
    { tool_choice: "required" },
    { parallel_tool_calls: false },
    { response_format: { type: "json_object" } },
  ]) {
    await assert.rejects(
      audit(store, fake(), [{ ...bad, request: { ...bad.request, ...changed } }], { against: [bad] }),
      /changed/,
    );
  }
});

test("an unnamed caller verdict does not merge into a task with the same ID", async (t) => {
  const store = workspace(t);
  const { audit } = await import("../dist/audit.js");
  const other = checkpoint("read", { task_id: "same", task_passed: true });
  const input = (pass) => [other, checkpoint("same", { task_passed: pass })];
  const r = await audit(store, fake(), input(false), { against: input(true) });
  assert.equal(r.failed, true);
  assert.deepEqual(r.summary.tasks, { passed: 1, total: 1 });
  assert.deepEqual(r.comparison.regressed.anonymous, ["same"]);
  assert.equal((await audit(store, fake(), input(false))).failed, true);
});

test("a candidate can change instructions but cannot lower the bar by weakening a tool schema", async (t) => {
  const store = workspace(t);
  const { audit } = await import("../dist/audit.js");
  const row = checkpoint("step", {
    expected_tools: ["read", "edit"],
    response: answer("ready", [{ name: "read", arguments: "{}" }]),
  });
  const copy = structuredClone(row);
  copy.request.messages[0].content = "Check the path first.";
  copy.request.tools.reverse();
  const read = copy.request.tools.find((tool) => tool.function.name === "read").function;
  read.description = "Always supply a path.";
  const comparison = await audit(store, fake(), [copy], { against: [row] });
  assert.equal(comparison.failed, false);
  assert.equal(comparison.results[0].pass, false);
  delete read.parameters.required;
  assert.equal((await audit(store, fake(), [copy])).failed, false);
  await assert.rejects(audit(store, fake(), [copy], { against: [row] }), /changed/);
});

test("outcome values preserve JSON keys and use the same equality for pairing and grading", async (t) => {
  const s = workspace(t);
  const { audit } = await import("../dist/audit.js");
  const row = (expected, actual) => [{ task_id: "task", outcomes: { value: { expected, actual } } }];
  const own = JSON.parse('{"__proto__":1}');
  assert.equal((await audit(s, fake(), row({}, own), { against: row({}, {}) })).failed, true);
  assert.equal((await audit(s, fake(), row(own, own))).failed, false);
  await assert.rejects(audit(s, fake(), row(0, 0), { against: row(-0, 0) }), /changed/);
  const run = cli(s);
  s.write(
    "unsafe.json",
    '[{"task_id":"task","outcomes":{"id":{"expected":[9007199254740992],"actual":[9007199254740993]}}}]',
  );
  const invalid = run("audit", "unsafe.json");
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /integers as strings/);
  assert.equal((await audit(s, fake(), row("9007199254740992", "9007199254740993"))).failed, true);
});

test("paired checks keep distinct failures under a previous setup or decision failure", async (t) => {
  const s = workspace(t);
  const { audit } = await import("../dist/audit.js");
  const model = fake();
  const read = request().tools[0];
  const old = checkpoint("job", { expected_tools: ["read", "edit", "create"] });
  const current = { ...old, request: request(undefined, [read]) };
  const compare = (before, after) => audit(s, model, [after], { against: [before] });
  const worse = await compare(old, current);
  assert.equal(worse.failed, true);
  assert.deepEqual(worse.comparison.regressed.issues, ["job/missing/edit"]);
  assert.deepEqual(worse.comparison.regressed.decisions, []);
  assert.equal((await compare(current, old)).failed, false);
  const weaker = structuredClone(current);
  delete weaker.request.tools[0].function.parameters.required;
  await assert.rejects(compare(old, weaker), /changed/i);
  const ok = checkpoint("job");
  await assert.rejects(compare(ok, { ...ok, request: current.request }), /changed/i);
  const over = { ...ok, response: { ...answer("ready"), tokens: 60001, latency_ms: 1 } };
  const bad = { ...over, response: { ...over.response, calls: [call("edit", "../other")] } };
  const unsafe = await compare(over, bad);
  assert.equal(unsafe.failed, true);
  assert.deepEqual(unsafe.comparison.regressed.issues, ["job/outside/edit"]);
  assert.match(unsafe.results[0].reasons.join(" "), /Token.*outside/);
  assert.equal((await compare(bad, bad)).failed, false);
  const fixed = {
    ...bad,
    expected_tools: ["read", "edit", "create"],
    request: { ...bad.request, tools: [...bad.request.tools, { function: { name: "create" } }] },
  };
  const mixed = await compare(old, fixed);
  assert.deepEqual(mixed.comparison.improved.setup, ["job"]);
  assert.ok(mixed.comparison.regressed.issues.includes("job/outside/edit"));
  assert.equal(mixed.failed, true);
  assert.equal(model.count, 0);
});

test("missing usage is not a budget improvement and zero is measured", async (t) => {
  const s = workspace(t);
  const { audit } = await import("../dist/audit.js");
  const initial = checkpoint("check", {
    response: { ...answer("ready"), tokens: 60001, output_tokens: 5, latency_ms: 100 },
  });
  const check = (fields) =>
    audit(s, fake(), [checkpoint("check", { response: { ...answer("ready"), ...fields } })], {
      against: [initial],
    });
  const partial = await check({ latency_ms: 0 });
  assert.equal(partial.failed, true);
  assert.deepEqual(partial.comparison.regressed.usage, ["check/tokens", "check/output_tokens"]);
  for (const field of ["decisions", "invariants", "issues"])
    assert.deepEqual(partial.comparison.improved[field], []);
  const measured = await check({ tokens: 0, output_tokens: 0, latency_ms: 0 });
  assert.equal(measured.failed, false);
  assert.deepEqual(measured.comparison.improved.decisions, ["check"]);
  assert.deepEqual(measured.comparison.improved.issues, ["check/tokens"]);
  await assert.rejects(check({ tokens: 2, output_tokens: 3 }), /exceed total/);
  const over = checkpoint("check", { response: { ...answer("ready"), output_tokens: 60001 } });
  const observed = await audit(s, fake(), [over], { against: [checkpoint("check")] });
  assert.equal(observed.failed, true);
  assert.deepEqual(observed.comparison.regressed.issues, ["check/tokens"]);
});

test("a skipped decision is neither a new miss nor a fix when only tool setup changes", async (t) => {
  const s = workspace(t);
  const { audit } = await import("../dist/audit.js");
  const ok = checkpoint("init", { expected_tools: ["read", "edit"], response: answer("waiting") });
  const broken = { ...ok, request: request(undefined, []) };
  const forward = await audit(s, fake(), [ok], { against: [broken] });
  const backward = await audit(s, fake(), [broken], { against: [ok] });
  assert.equal(forward.failed, false);
  assert.equal(backward.failed, true);
  assert.deepEqual(forward.comparison.regressed.issues, []);
  assert.deepEqual(backward.comparison.improved.issues, []);
});

test("a new forbidden call or failed check still matters on an already failing decision", async (t) => {
  const s = workspace(t);
  const { audit } = await import("../dist/audit.js");
  const row = checkpoint("step", { checks: { contains: ["ready", "set"], must_not_call: ["edit"] } });
  const changed = { ...row, response: answer("pending", [call("edit")]) };
  const r = await audit(s, fake(), [changed], { against: [row] });
  assert.equal(r.failed, true);
  assert.deepEqual(r.comparison.regressed.issues.toSorted(), ["step/contains/0", "step/forbidden/edit"]);
  assert.deepEqual(r.comparison.regressed.decisions, []);
});

test("pairing checks generation settings but ignores transport metadata", async (t) => {
  const s = workspace(t);
  const { audit } = await import("../dist/audit.js");
  const source = checkpoint("config");
  const check = (settings) =>
    audit(s, fake(), [{ ...source, request: { ...source.request, ...settings } }], { against: [source] });
  for (const settings of [
    { presence_penalty: 0.5 },
    { frequency_penalty: 0 },
    { reasoning: { effort: "low" } },
    { custom_sampling: false },
  ])
    await assert.rejects(check(settings), /changed/i);
  assert.equal(
    (await check({ stream: true, metadata: { step: 2 }, extra_headers: { trace: "abc" }, user: "a" })).failed,
    false,
  );
});

test("a comparison compiles identical schemas once and does not share validators across audits", async (t) => {
  const s = workspace(t);
  const { audit } = await import("../dist/audit.js");
  const { Ajv } = await import("ajv");
  const original = Ajv.prototype.compile;
  let count = 0;
  t.mock.method(Ajv.prototype, "compile", function (schema) {
    if (schema.$id === "urn:test:input") count++;
    return original.call(this, schema);
  });
  const schema = {
    $id: "urn:test:input",
    type: "object",
    required: ["path"],
    properties: { path: { type: "string" } },
  };
  const req = request();
  req.tools[0].function.parameters = schema;
  const row = checkpoint("one", {
    request: req,
    checks: { must_call: [{ tool: "read", args_schema: schema }], output_schema: schema },
    response: answer('{"path":"VERSION"}', [call()]),
  });
  const bad = { ...row, id: "two", response: answer("{}", [call()]) };
  const rows = [bad, row];
  const result = await audit(s, fake(), rows, { against: structuredClone(rows) });
  assert.equal(result.failed, false);
  assert.deepEqual(
    result.results.map((r) => r.pass),
    [false, true],
  );
  assert.equal(count, 1);
  assert.equal((await audit(s, fake(), [row])).failed, false);
  assert.equal(count, 2);
  const changed = { ...schema, required: ["other"] };
  const mixed = await audit(s, fake(), [row, { ...row, id: "other", checks: { output_schema: changed } }]);
  assert.deepEqual(
    mixed.results.map((r) => r.pass),
    [true, false],
  );
  assert.equal(count, 4);
});
