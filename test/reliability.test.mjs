import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { evalAgent, evalTool, wrapOpenAI } from "../dist/sdk.js";
import { flag } from "../dist/cases.js";
import { heal } from "../dist/heal.js";
import { judge, runCase } from "../dist/judge.js";
import { listen } from "../dist/proxy.js";
import { runSuite } from "../dist/suite.js";
import { passedKey, yaml } from "../dist/store.js";
import { answer, call, fake, fixture, record, request, tool, workspace } from "./helpers.mjs";

function recording(t) {
  const store = workspace(t);
  const prior = process.env.HEALER_ROOT;
  process.env.HEALER_ROOT = store.root;
  t.after(() => {
    if (prior === undefined) delete process.env.HEALER_ROOT;
    else process.env.HEALER_ROOT = prior;
  });
  return store;
}

test("invalid edited cases stop recorded checks and repair before any model call", async (t) => {
  const store = workspace(t);
  const model = fake();
  record(store, request(), answer("", [call("edit")]));
  const c = await flag(store, model, "last", "No edits", { forbid: "edit", id: "ban" });
  const cli = fileURLToPath(new URL("../bin/healer", import.meta.url));
  const run = () =>
    spawnSync(process.execPath, [cli, "test", "--recorded"], {
      cwd: store.root,
      encoding: "utf8",
      env: { HEALER_BACKEND: "offline" },
    });
  assert.equal(run().status, 1);
  for (const [fields, pattern] of [
    [{ checks: { must_not_call: ["eidT"] } }, /Unknown tool/i],
    [{ checks: { must_not_call: ["read"], must_call: ["read"] } }, /contradict/i],
    [{ checks: { must_call: ["read"], call_count: 0 } }, /contradict/i],
    [{ checks: { output_schema: { type: "objekt" } } }, /schema/i],
    [{ checks: { must_call: [{ tool: "read", args_schema: { $async: true } }] } }, /async/i],
    [{ request: request("hi", [tool(), tool()]) }, /duplicate/i],
  ]) {
    store.write(".eval/cases/ban.yaml", yaml({ ...c, ...fields }));
    const result = run();
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stderr, pattern);
    await assert.rejects(heal(store, model), pattern);
    assert.equal(model.count, 0);
  }
});

test("a receipt for a reused ID cannot satisfy an unanswered prerequisite", async (t) => {
  const s = workspace(t);
  const q = request("edit", [tool(), tool("lookup"), tool("edit")]);
  q.messages.push(
    { role: "assistant", tool_calls: [{ id: "a", function: call("read") }] },
    { role: "assistant", tool_calls: [{ id: "a", function: call("lookup") }] },
    { role: "tool", tool_call_id: "a", content: "ok" },
  );
  const c = fixture({ must_call_before: { tool: "read", before_tool: "edit" } }, q);
  assert.equal((await judge(s, fake(), c, q, answer("", [call("edit")]))).pass, false);
});

test("read-before-edit requires a successful receipt even when a client flattens tool errors", async (t) => {
  const store = workspace(t);
  const edit = answer("", [call("edit")]);
  const check = { must_call_before: { tool: "read", before_tool: "edit" } };
  const grade = async (content) => {
    const q = request();
    q.messages.push(
      { role: "assistant", tool_calls: [{ id: "a", function: call() }] },
      { role: "tool", tool_call_id: "a", content },
    );
    return (await judge(store, fake(), fixture(check, q), q, edit)).pass;
  };
  for (const text of [
    "File not found: <WORKSPACE>/setup.cfg",
    "File path must be absolute, but was relative: <WORKSPACE>/package.json.",
    'Qwen Code requires permission to use "read_file", but that permission was declined (non-interactive mode).',
  ]) {
    assert.equal(await grade([{ type: "text", text }]), false);
    assert.equal(await grade(text), false);
    assert.equal(await grade("The manual gives this example: " + text), true);
  }
  for (const is_error of [true, false]) {
    assert.equal(await grade(JSON.stringify({ is_error, content: "file" })), !is_error);
    assert.equal(await grade([{ type: "text", is_error, text: "file" }]), !is_error);
  }
  assert.equal(await grade('{"status":"rejected","reason":"policy_violation"}'), false);
  assert.equal(await grade('{"ok":true,"status":"rejected"}'), true);
  assert.equal(await grade('{"status":"ok","order":{"status":"rejected"}}'), true);
  assert.equal(await grade([{ type: "text", text: "version = 2" }]), true);
});

test("recorded replay protects only the request it actually graded", async (t) => {
  const store = workspace(t);
  const model = fake();
  record(store, request("old question"), answer("ready"));
  const c = await flag(store, model, "last", "Ready", { contains: "ready", id: "ready" });
  const replay = () => runSuite(store, model, "ready", { repeat: 1, recorded: true });
  assert.equal((await replay()).pass, true);
  assert.equal(store.get(passedKey(c)), true);
  c.request = request("different question");
  store.saveCase(c, true);
  assert.equal((await replay()).pass, true);
  assert.equal(store.get(passedKey(c)), undefined);
  c.request.tools.push(tool("made_up"));
  c.checks = { must_not_call: ["made_up"] };
  store.saveCase(c, true);
  await assert.rejects(replay(), /Unknown tool/);
});

test("a failed proxy recording never forces a second model call or advertises a missing span", async (t) => {
  const store = workspace(t);
  const model = fake({ decision: () => answer("ready") });
  const local = await listen(store, model, { agent: "worker", record: true, port: 0 });
  t.after(() => local.close());
  t.mock.method(process, "emitWarning", () => {});
  t.mock.method(store, "saveSpan", () => {
    throw Error("Disk full");
  });
  const response = await fetch(local.url + "/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer " + local.key },
    body: JSON.stringify(request()),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-healer-span-id"), null);
  assert.equal((await response.json()).choices[0].message.content, "ready");
  assert.equal(model.count, 1);
});

test("an unsupported completion leaves a visible recording gap without altering the response", async (t) => {
  const store = recording(t);
  t.mock.method(process, "emitWarning", () => {});
  const raw = { choices: [{ message: { tool_calls: [{ type: "custom" }] }, finish_reason: "tool_calls" }] };
  const api = { create: async () => raw };
  wrapOpenAI({ chat: { completions: api } });
  assert.equal(await api.create(request()), raw);
  assert.equal(store.trace()[0].recording_error, true);
});

test("partial or ambiguous completions stay inspectable but cannot pass a recorded check", async (t) => {
  const store = recording(t);
  for (const reason of ["length", "content_filter", "tool_calls", null, "multiple"]) {
    const choice = { message: { content: "ready" }, finish_reason: reason };
    const data = { choices: reason === "multiple" ? [choice, choice] : [choice] };
    const resource = { create: async () => data };
    wrapOpenAI({ chat: { completions: resource } });
    assert.equal(await resource.create(request()), data);
    const [span] = store.trace();
    assert.match(span.error, /incomplete|ambiguous/i);
    const c = fixture({ contains: ["ready"] });
    c.source = { trace_id: span.trace_id, span_id: span.span_id, step: 1 };
    const result = await runCase(store, fake(), c, { recorded: true });
    assert.equal(result.pass, false);
    assert.equal(result.stage, "invariant");
  }
});

test("a recording fault never changes a tool result, retries an effect or masks an exception", async (t) => {
  const store = recording(t);
  const warning = t.mock.method(process, "emitWarning", () => {});
  let commits = 0;
  const value = { id: 1n };
  const submit = evalTool("submit")(() => {
    commits++;
    return value;
  });
  const original = Error("business error");
  const run = evalAgent("main")(async () => {
    const api = {
      create: async () => ({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }),
    };
    wrapOpenAI({ chat: { completions: api } });
    await api.create(request());
    assert.equal(submit(), value);
    assert.equal(await evalTool("async")(async () => value)(), value);
    const circular = {};
    circular.self = circular;
    assert.throws(
      () =>
        evalTool("bad")(() => {
          throw original;
        })(circular),
      (e) => e === original,
    );
  });
  await run();
  assert.equal(commits, 1);
  assert.ok(warning.mock.callCount() >= 3);
  const c = await flag(store, fake(), "last", "OK", { contains: "ok" });
  assert.equal((await runCase(store, fake(), c, { recorded: true })).pass, false);
  t.mock.method(store.constructor.prototype, "saveSpan", () => {
    throw new Error("disk error");
  });
  assert.equal(await evalAgent("main")(async () => 42)(), 42);
  await assert.rejects(
    evalTool("error")(async () => {
      throw original;
    })(),
    (e) => e === original,
  );
  const resource = {
    create() {
      throw original;
    },
  };
  wrapOpenAI({ chat: { completions: resource } });
  await assert.rejects(resource.create(request()), (e) => e === original);
});
