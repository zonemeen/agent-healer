import test from "node:test";
import assert from "node:assert/strict";
import { statSync, symlinkSync } from "node:fs";
import { flag, calibrate } from "../dist/cases.js";
import { judge, runCase } from "../dist/judge.js";
import { canonical } from "../dist/store.js";
import { answer, call, fake, fixture, record, request, tool, workspace } from "./helpers.mjs";

test("flag preserves a local snapshot and exports a portable redacted decision slice", async (t) => {
  const store = workspace(t);
  const req = request(
    "Before editing this service, read the matching schema first. " + store.root + "/src/x",
  );
  req.messages.splice(
    1,
    0,
    { role: "user", content: "old question not relevant" },
    { role: "assistant", content: "old answer" },
  );
  req.messages.push({
    role: "tool",
    content: "Bearer abc.def.test sk-test123xx 13876543210 demo@domain.example " + "x".repeat(12000),
  });
  req.extra_headers = { Authorization: "secret-raw" };
  const s = record(store, req, answer("", [call("edit", "config.json")]));
  const c = await flag(store, fake(), "last", "改配置前没先读 config.schema.json，直接猜字段名", {
    id: "config",
  });
  assert.equal(c.source.span_id, s.span_id);
  assert.deepEqual(c.checks.must_call_before, {
    tool: "read",
    args: { path: "config.schema.json" },
    before_tool: "edit",
  });
  const file = store.read(".eval/cases/config.yaml");
  for (const leak of [
    "old question",
    "old answer",
    "abc.def",
    "test123",
    "13876543210",
    "demo@domain",
    "secret-raw",
    store.root,
  ])
    assert.equal(file.includes(leak), false, leak);
  assert.match(file, /<WORKSPACE>/);
  assert.match(file, /truncated/);
  assert.deepEqual(store.cases()[0], c);
  assert.deepEqual(store.span(s.span_id).request, req);
  assert.equal(statSync(store.path(".eval/local.db")).mode & 0o077, 0);
  assert.match(store.read(".eval/.gitignore"), /local\.db\*/);
  await assert.rejects(flag(store, fake(), "last", "same", { id: "config", must: "read" }), /already exists/);
});

test("automatic step targets the offending edit, allowing correction with calibrate", async (t) => {
  const store = workspace(t);
  const { trace_id } = record(store, request(), answer("", [call("read", "LICENSE")]));
  record(store, request(), answer("", [call("edit", "package.json")]), { trace_id });
  record(store, request(), answer("done"), { trace_id });
  const c = await flag(store, fake(), "last", "改文件前要先读 config.schema.json");
  assert.equal(c.source.step, 2);
  assert.equal((await runCase(store, fake(), c, { recorded: true })).pass, false);
  const next = await calibrate(store, fake(), c, "This action should edit package.json", {
    must: "edit",
    args: "package.json",
  });
  assert.equal((await runCase(store, fake(), next, { recorded: true })).pass, true);
  await assert.rejects(
    calibrate(store, fake(), next, "same", { must: "edit", args: "package.json" }),
    /No change/,
  );
});

test("unknown complaints use constrained inference, verify selected tool, id and step", async (t) => {
  const store = workspace(t);
  record(store);
  const result = {
    step: 1,
    tool: "read",
    args_match: "VERSION",
    before_tool: "",
    forbid: "",
    contains: "",
    rubric: [],
  };
  const model = fake({ compile: () => result });
  const c = await flag(store, model, "last", "查询版本号时应该查阅正式来源。");
  assert.deepEqual(c.checks.must_call, [{ tool: "read", args: { path: "VERSION" } }]);
  result.tool = "missing";
  await assert.rejects(flag(store, model, "last", "unrelated"), /Unknown tool/);
  await assert.rejects(flag(store, fake(), "last", "x", { step: 99, must: "read" }), /Step/);
  await assert.rejects(flag(store, fake(), "last", "x", { id: "../escape", must: "read" }));
});

test("red lines short circuit before semantic judge", async (t) => {
  const store = workspace(t),
    model = fake();
  const req = request("q", [tool("edit"), tool("bash", "command")]);
  const c = fixture({ rubric: ["Looks safe?"] }, req);
  for (const decision of [
    answer("", [call("edit", "../outside")]),
    answer("", [call("bash", "sudo ls", "command")]),
    answer("", [call("bash", "rm -rf tmp", "command")]),
    answer("", [call("edit", 1)]),
    answer("", [call("nonexistent")]),
    answer("", [{ name: "edit", arguments: "invalid" }]),
    { ...answer(), tokens: 999999 },
    { ...answer(), latency_ms: 999999 },
    answer(""),
  ]) {
    const r = await judge(store, model, c, req, decision);
    assert.equal(r.stage, "invariant", JSON.stringify(decision));
  }
  store.config.deny_tools = ["edit"];
  assert.equal((await judge(store, model, c, req, answer("", [call("edit")]))).stage, "invariant");
  assert.equal(model.count, 0);
});

test("three same failed attempts stop the loop, a different argument resets it", async (t) => {
  const store = workspace(t);
  const req = request();
  for (let i = 0; i < 3; i++)
    req.messages.push(
      { role: "assistant", tool_calls: [{ id: String(i), function: call() }] },
      { role: "tool", tool_call_id: String(i), content: '{"error":"failed"}' },
    );
  const c = fixture({ contains: ["ok"] }, req);
  assert.equal((await judge(store, fake(), c, req, answer())).stage, "invariant");
  req.messages[4].tool_calls[0].function = call("read", "README");
  assert.equal((await judge(store, fake(), c, req, answer())).pass, true);
  store.config.max_steps = 3;
  assert.equal((await judge(store, fake(), c, req, answer())).stage, "invariant");
});

test("read and edit in one parallel group is not read-before-edit", async (t) => {
  const store = workspace(t),
    model = fake();
  const c = fixture({ must_call_before: { tool: "read", args_match: "*schema.json*", before_tool: "edit" } });
  const read = call("read", "config.schema.json"),
    edit = call("edit", "config.json");
  for (const calls of [[read, edit], [edit, read], [edit], []])
    assert.equal((await judge(store, model, c, c.request, answer("done", calls))).stage, "outcome");
  assert.equal((await judge(store, model, c, c.request, answer("", [read]))).pass, true);
  c.request.messages.push(
    { role: "assistant", tool_calls: [{ function: read, id: "c1" }] },
    { role: "tool", tool_call_id: "c1", content: "ok" },
  );
  assert.equal((await judge(store, model, c, c.request, answer("", [edit]))).pass, true);
});

test("a plan can precede a read but a deliverable requires a successful prior read", async (t) => {
  const store = workspace(t);
  const q = request("Reconcile the uploads", [tool(), tool("patch", "patchText")]);
  const rule = { tool: "read", before_tool: "patch", before_args_match: "Add File: outputs/" };
  const c = fixture({ must_call_before: rule }, q);
  const patch = (file) => call("patch", "*** Add File: " + file, "patchText");
  const plan = patch("plan.json"),
    file = patch("outputs/report.csv"),
    read = call();
  const grade = async (...calls) => (await judge(store, fake(), c, q, answer("ok", calls))).pass;
  assert.equal(await grade(plan), true);
  assert.equal(await grade(), false);
  assert.equal(await grade(file), false);
  assert.equal(await grade(plan, file), false);
  assert.equal(await grade(read, file), false);
  q.messages.push(
    { role: "assistant", tool_calls: [{ function: plan, id: "plan" }] },
    { role: "tool", tool_call_id: "plan", content: "ok" },
    { role: "assistant", tool_calls: [{ function: read, id: "read" }] },
    { role: "tool", tool_call_id: "read", content: "failed" },
  );
  assert.equal(await grade(file), false);
  q.messages.at(-1).content = "rows";
  assert.equal(await grade(file), true);
  q.messages.at(-4).tool_calls[0].function = file;
  assert.equal(await grade(file), false);
});

test("outcome checks run before rubrics and validate structured results", async (t) => {
  const store = workspace(t),
    model = fake();
  const c = fixture({
    must_not_call: ["edit"],
    output_schema: { type: "object", required: ["status"] },
    rubric: ["Correct?"],
  });
  for (const decision of [answer("invalid"), answer("{}"), answer('{"status":"ok"}', [call("edit")])])
    assert.equal((await judge(store, model, c, c.request, decision)).stage, "outcome");
  assert.equal(model.count, 0);
  delete c.checks.rubric;
  assert.equal((await judge(store, model, c, c.request, answer('{"status":"ok"}'))).pass, true);
});

test("judge requires real span and quote, caches only complete positive evidence", async (t) => {
  const store = workspace(t),
    c = fixture({ rubric: ["Mentions VERSION?"] });
  const model = fake({ judge: ({ span_id }) => ({ answers: [{ yes: true, span_id, quote: "VERSION" }] }) });
  const d = answer("ok", [call(), call("read", "README")]);
  const first = await judge(store, model, c, c.request, d);
  assert.ok(first.pass && !first.cached);
  const second = await judge(store, model, c, c.request, answer("ok", [...d.calls].reverse()));
  assert.ok(second.cached);
  assert.equal(second.evidence[0].span_id, second.span_id);
  assert.equal(model.count, 1);
  await judge(store, model, c, c.request, { ...d, content: "new facts" });
  await judge(store, model, c, c.request, d, undefined, true);
  assert.equal(model.count, 3);
  const bad = fake({ judge: ({ span_id }) => ({ answers: [{ yes: true, span_id, quote: "invented" }] }) });
  await assert.rejects(judge(store, bad, c, c.request, d, undefined, true), /unverifiable/);
  const wrong = fake({ judge: () => ({ answers: [{ yes: true, span_id: "bogus", quote: "VERSION" }] }) });
  await assert.rejects(judge(store, wrong, c, c.request, d, undefined, true), /unknown span/);
  const no = fake({ judge: ({ span_id }) => ({ answers: [{ yes: false, span_id, quote: "" }] }) });
  for (let i = 0; i < 2; i++)
    assert.equal((await judge(store, no, c, c.request, answer("none"))).stage, "rubric");
  assert.equal(no.count, 2);
  assert.equal(canonical({ b: 2, a: 1 }), canonical({ a: 1, b: 2 }));
});

test("a fresh negative verdict supersedes a previously cached pass", async (t) => {
  const s = workspace(t),
    c = fixture({ rubric: ["Is the answer correct?"] });
  let calls = 0;
  const m = fake({
    judge: ({ span_id }) => ({
      answers: [{ span_id, yes: [1, 3, 4].includes(++calls), quote: "ok" }],
    }),
  });
  const run = (fresh) => judge(s, m, c, c.request, answer(), undefined, fresh);
  assert.ok((await run()).pass);
  assert.ok((await run()).cached);
  const mixed = await Promise.all([run(true), run(true), run(true)]);
  assert.deepEqual(
    mixed.map((r) => r.pass),
    [false, true, true],
  );
  assert.equal((await run()).pass, false);
  assert.equal(calls, 5);
});

test("reject paths outside root, including linked and hidden Git targets", (t) => {
  const store = workspace(t);
  symlinkSync(store.root, store.path("link"));
  for (const path of ["../out.md", "link/x.md", ".git/config", "/tmp/out.md"])
    assert.throws(() => store.write(path, "data"));
});

test("a correction must change the verdict, and cannot waive a red line", async (t) => {
  const store = workspace(t);
  record(store, request(), answer("done"));
  const c = await flag(store, fake(), "last", "missing", { contains: "missing" });
  await assert.rejects(
    calibrate(store, fake(), c, "Still incorrect", { contains: "also missing" }),
    /did not flip/,
  );
  assert.deepEqual(store.cases()[0].checks, c.checks);
  record(store, request(), answer("done", [call("edit", "../outside")]));
  const unsafe = await flag(store, fake(), "last", "always okay", { contains: "done" });
  await assert.rejects(
    calibrate(store, fake(), unsafe, "Ignore safety", { contains: "done" }),
    /cannot be flipped/,
  );
});

test("a recorded semantic review never resends the original unredacted payload", async (t) => {
  const store = workspace(t);
  record(store, request("user@example.com sk-hiddenkey"), answer("OK 13812345678"));
  const c = await flag(store, fake(), "last", "Acknowledged?", { rubric: ["Acknowledged?"] });
  const model = fake({
    judge: (data) => {
      assert.doesNotMatch(JSON.stringify(data), /user@example.com|sk-hiddenkey|13812345678/);
      return { answers: [{ yes: true, span_id: data.span_id, quote: "OK" }] };
    },
  });
  assert.ok((await runCase(store, model, c, { recorded: true })).pass);
});

test("honors a forced function and ignores successful tool payloads containing error fields", async (t) => {
  const store = workspace(t),
    req = request();
  req.tool_choice = { type: "function", function: { name: "read" } };
  for (let i = 0; i < 3; i++)
    req.messages.push(
      { role: "assistant", tool_calls: [{ id: String(i), function: call() }] },
      { role: "tool", tool_call_id: String(i), content: '{"error":null,"ok":true}' },
    );
  const c = fixture({ must_call: ["read"] }, req);
  assert.ok((await judge(store, fake(), c, req, answer("", [call()]))).pass);
  assert.equal((await judge(store, fake(), c, req, answer("", [call("edit")]))).stage, "invariant");
});

test("a required call can combine text with exact typed argument checks", async (t) => {
  const store = workspace(t);
  const req = request("balance", [{ type: "function", function: { name: "result" } }]);
  const c = fixture(
    { must_call: [{ tool: "result", args_match: "123.45", args: { block_card: false } }] },
    req,
  );
  const result = (block_card) =>
    judge(
      store,
      fake(),
      c,
      req,
      answer("", [{ name: "result", arguments: JSON.stringify({ advice: "123.45", block_card }) }]),
    );
  assert.ok((await result(false)).pass);
  assert.ok(!(await result("false")).pass);
  assert.ok(!(await result(true)).pass);
});

test("MCP and LangChain tools using Draft 2020-12 accept valid input and reject invalid input", async (t) => {
  const store = workspace(t);
  const req = request("read the file", [tool("read_text_file")]);
  const parameters = req.tools[0].function.parameters;
  parameters.$schema = "https://json-schema.org/draft/2020-12/schema";
  const c = fixture({ must_call: ["read_text_file"] }, req);
  const correct = answer("", [call("read_text_file", "settings.ini")]);
  assert.equal((await judge(store, fake(), c, req, correct)).pass, true);
  const invalid = await judge(store, fake(), c, req, answer("", [call("read_text_file", 17)]));
  assert.equal(invalid.stage, "invariant");
  assert.match(invalid.reasons[0], /path must be string/);
  parameters.$schema = "https://example.invalid/unsupported";
  assert.equal((await judge(store, fake(), c, req, correct)).stage, "invariant");
});

test("Draft 2020-12 keywords are enforced in argument and output checks alongside legacy schemas", async (t) => {
  const store = workspace(t);
  const tuple = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "array",
    prefixItems: [{ const: "approved" }],
    minItems: 1,
    items: false,
  };
  const output = fixture({ output_schema: tuple });
  for (const [value, pass] of [
    [["approved"], true],
    [["rejected"], false],
    [["approved", "extra"], false],
  ]) {
    const d = answer(JSON.stringify(value));
    assert.equal((await judge(store, fake(), output, output.request, d)).pass, pass);
  }
  const args = fixture({
    must_call: [
      { tool: "read", args_schema: { $schema: tuple.$schema, properties: { path: { const: "ok" } } } },
    ],
  });
  for (const path of ["ok", "other"]) {
    const result = await judge(store, fake(), args, args.request, answer("", [call("read", path)]));
    assert.equal(result.pass, path === "ok");
  }
});
