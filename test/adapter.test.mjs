import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { symlinkSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { listen, proxy } from "../dist/proxy.js";
import pi from "../dist/pi.js";
import { bindPrompt, evalAgent, evalTool, wrapOpenAI } from "../dist/sdk.js";
import { z } from "zod";
import { Codex, decide } from "../dist/model.js";
import { runCase } from "../dist/judge.js";
import { flag } from "../dist/cases.js";
import { answer, call, fake, request, tool, workspace } from "./helpers.mjs";

test("Codex serializes quoted file contents exactly once and preserves mixed tool signatures", async (t) => {
  const store = workspace(t);
  const model = new Codex(store.config);
  const writer = tool("write");
  writer.function.parameters.required.push("content");
  writer.function.parameters.properties.content = { type: "string" };
  const reader = tool("read");
  reader.function.parameters.properties.limit = { type: "integer" };
  const patch = { path: "drafts/test/SKILL.md", content: '中文示例\n{"count":3,"folder":"a\\\\b"}' };
  const encoded = JSON.stringify({ path: "notes.txt", limit: 3 });
  model.query = async (instruction, _, schema) => {
    assert.match(instruction, /provided object schema/);
    z.toJSONSchema(schema, { target: "draft-7" });
    const write = (args) => ({ name: "write", arguments: args });
    for (const bad of [{ path: "missing-content" }, { ...patch, extra: true }, JSON.stringify(patch)])
      assert.throws(() => schema.parse(answer("", [write(bad)])));
    const value = schema.parse(answer("", [write(patch), { name: "read", arguments: encoded }]));
    return { value, tokens: 30, output_tokens: 10, latency_ms: 50 };
  };
  const result = await decide(model, request("Write the skill", [reader, writer]));
  assert.deepEqual(JSON.parse(result.calls[0].arguments), patch);
  assert.equal(result.calls[1].arguments, encoded);
  assert.equal(result.tokens, 30);
  model.query = async (instruction, _, schema) => {
    assert.doesNotMatch(instruction, /provided object schema/);
    return { value: schema.parse(answer("", [call()])), tokens: 5, latency_ms: 3 };
  };
  const dynamic = tool("tag");
  dynamic.function.parameters.patternProperties = { "^label_": { type: "string" } };
  const nullable = tool("reset");
  nullable.function.parameters.properties.path.nullable = true;
  for (const variable of [reader, dynamic, nullable])
    assert.deepEqual((await decide(model, request("Read", [variable]))).calls, [call()]);
});

test("authenticated local chat endpoint serves tools, SSE and JSON; no recording duplicates", async (t) => {
  const store = workspace(t);
  const model = fake({ decision: () => answer("", [call()]) });
  const server = await listen(store, model, { agent: "weather", record: true, port: 0, singleTask: true });
  t.after(() => server.close());
  const post = (body, key = server.key) =>
    fetch(server.url + "/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer " + key, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  assert.equal((await post(request(), "bad-token")).status, 401);
  assert.equal((await post({ messages: [] })).status, 400);
  const first = await (await post(request())).json();
  assert.equal(first.choices[0].message.tool_calls[0].function.arguments, call().arguments);
  assert.equal(first.usage.completion_tokens, 4);
  const second = await (await post({ ...request(), stream: true })).text();
  assert.match(second, /"finish_reason":"tool_calls"/);
  assert.match(second, /data: \[DONE\]/);
  const spans = store.trace(server.trace_id);
  assert.equal(spans.length, 2);
  assert.equal(spans[1].parent_span_id, spans[0].span_id);
  assert.equal(spans[0].agent_id, "weather");
  assert.equal(model.count, 2);
});

test("only a local child gets declared workspace read paths back, in JSON and SSE", async (t) => {
  const store = workspace(t);
  store.write("src/index.ts", "test");
  symlinkSync(store.path("src"), store.path("alias"), "dir");
  const path = "<WORKSPACE>/src/index.ts";
  const calls = [
    call("read_file", path, "file_path"),
    call("read", path),
    call("read_text_file", path),
    call("edit", path),
    call("read_file", path, "path"),
    call("read", "src/index.ts"),
    ...[
      "../a",
      "/etc/passwd",
      "src/../a",
      "alias/index.ts",
      ".eval/local.db",
      ".GIT/config",
      "src/.env.local",
    ].map((file) => call("read", "<WORKSPACE>/" + file)),
  ];
  const model = fake({
    decision: (body) => {
      assert.equal(JSON.stringify(body).includes(store.root), false);
      return answer(path, calls);
    },
  });
  const local = async (singleTask) => {
    const server = await listen(store, model, { agent: "files", record: true, port: 0, singleTask });
    t.after(() => server.close());
    return server;
  };
  const child = await local(true);
  const post = (server, req) =>
    fetch(server.url + "/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer " + server.key },
      body: JSON.stringify(req),
    });
  const req = request("Workspace: " + store.root + "/src", [
    tool("read_file", "file_path"),
    tool(),
    tool("read_text_file"),
    tool("edit"),
  ]);
  const expected = calls.map((c, i) =>
    i < 3 ? call(c.name, store.path("src/index.ts"), i ? "path" : "file_path") : c,
  );
  const jsonCalls = async (server, body) => {
    const reply = await (await post(server, body)).json();
    const message = reply.choices[0].message;
    assert.equal(message.content, path);
    return message.tool_calls.map((c) => c.function);
  };
  assert.deepEqual(await jsonCalls(child, req), expected);
  const sse = await (await post(child, { ...req, stream: true })).text();
  const chunks = sse.split("\n").filter((line) => line.startsWith("data: {"));
  const streamed = chunks.flatMap((line) => JSON.parse(line.slice(6)).choices[0]?.delta.tool_calls ?? []);
  assert.deepEqual(
    streamed.map((c) => c.function),
    expected,
  );
  for (const span of store.trace(child.trace_id)) {
    assert.equal(JSON.stringify(span.request).includes(store.root), false);
    assert.deepEqual(span.response.calls, calls);
  }
  assert.deepEqual(await jsonCalls(await local(false), req), calls);
  assert.deepEqual(await jsonCalls(child, request("Read files", req.tools)), calls);
  assert.deepEqual(await jsonCalls(child, request(store.root + "-other", req.tools)), calls);
  assert.deepEqual(await jsonCalls(child, { ...req, tools: [] }), calls);
});

test("proxy preserves child status; transport-only runs never double-record", async (t) => {
  const store = workspace(t);
  const model = fake({ decision: () => answer() });
  const code = await proxy(
    store,
    model,
    [
      process.execPath,
      "--input-type=module",
      "-e",
      `
    const reply=await fetch(process.env.OPENAI_BASE_URL+'/chat/completions',{
       method:'POST',headers:{authorization:'Bearer '+process.env.OPENAI_API_KEY},
       body:JSON.stringify({messages:[{role:'user',content:'ok'}]})});
    process.exit(reply.ok?7:1);`,
    ],
    "main",
    0,
    false,
  );
  assert.equal(code, 7);
  assert.equal(model.count, 1);
  assert.throws(() => store.trace(), /No model/);
});

test("TS wrapper keeps async parent-child relationships separate and sync tools synchronous", async (t) => {
  const store = workspace(t);
  const saved = process.env.HEALER_ROOT;
  process.env.HEALER_ROOT = store.root;
  t.after(() => {
    if (saved === undefined) delete process.env.HEALER_ROOT;
    else process.env.HEALER_ROOT = saved;
  });
  store.write("prompt.md", "TS prompt");
  assert.equal(bindPrompt("support", "prompt.md"), "TS prompt");
  assert.throws(() => bindPrompt("support", "other.md"), /Conflicting/);
  const localTool = evalTool("answer")((n) => n + 1);
  const api = {
    async create(req) {
      assert.equal(req.messages[0].content, "TS prompt");
      return {
        choices: [{ message: { content: "ok", tool_calls: [{ function: call() }] } }],
        usage: { total_tokens: 1, cost_usd: 0.002 },
      };
    },
  };
  const client = wrapOpenAI({ chat: { completions: api } });
  assert.equal(wrapOpenAI(client), client);
  const fn = evalAgent("support")(async (n) => {
    const req = request();
    req.messages[0].content = "TS prompt";
    const output = await client.chat.completions.create(req);
    assert.equal(output.choices[0].message.content, "ok");
    assert.equal(localTool(n), n + 1);
    return n;
  });
  assert.deepEqual(await Promise.all([fn(0), fn(2)]), [0, 2]);
  const spans = store.trace();
  assert.equal(spans.length, 3);
  const root = spans.find((s) => s.kind === "agent");
  assert.ok(
    spans
      .filter((s) => s !== root)
      .every((s) => s.parent_span_id === root.span_id && s.agent_id === "support"),
  );
  assert.equal(spans[0].response.calls[0].name, "read");
  assert.equal(spans[0].response.cost_usd, 0.002);
  assert.equal(store.db.prepare("select count(distinct trace_id) n from spans").get().n, 2);
});

test("the recorded TS tool envelope preserves named path checks without executing a write", async (t) => {
  const s = workspace(t);
  const saved = process.env.HEALER_ROOT;
  process.env.HEALER_ROOT = s.root;
  t.after(() => {
    if (saved === undefined) delete process.env.HEALER_ROOT;
    else process.env.HEALER_ROOT = saved;
  });
  const save = evalTool("save_report")(() => ({ ok: true }));
  const api = wrapOpenAI({
    chat: {
      completions: {
        async create() {
          return { choices: [{ message: { content: "ready" } }], usage: { total_tokens: 2 } };
        },
      },
    },
  });
  const run = evalAgent("worker")(async () => {
    await api.chat.completions.create(request());
    save({ path: "../adjacent/report" });
    await api.chat.completions.create(request());
  });
  await run();
  const action = s.trace().find((event) => event.kind === "tool");
  assert.ok(action.ended >= action.started);
  const c = await flag(s, fake(), "last", "Check response", { step: 2, contains: "ready" });
  const result = await runCase(s, fake(), c, { recorded: true });
  assert.equal(result.scope, "recorded-trace");
  assert.deepEqual(result.reasons, ["Write outside workspace"]);
});

test("CLI rejects invalid inputs, has useful exit codes and never invokes a model for recorded checks", async (t) => {
  const store = workspace(t);
  const cli = fileURLToPath(new URL("../bin/healer", import.meta.url));
  const run = (...args) =>
    spawnSync(process.execPath, [cli, ...args], {
      cwd: store.root,
      encoding: "utf8",
      env: { ...process.env, PATH: "" },
    });
  assert.equal(run("init").status, 0);
  assert.equal(run("test").status, 2);
  assert.equal(run("apply").status, 2);
  assert.equal(run("test", "--repeat", "0").status, 2);
  store.saveSpan({
    v: 1,
    kind: "llm",
    trace_id: "a",
    span_id: "b",
    started: 10,
    agent_id: "main",
    source: "test",
    request: request(),
    response: answer("secret sk-123abc"),
  });
  assert.equal(
    run("flag", "last", "-m", "missing version", "--contains", "VERSION", "--id", "missing").status,
    0,
  );
  const testResult = run("test", "--recorded", "--json");
  assert.equal(testResult.status, 1);
  assert.doesNotMatch(testResult.stdout, /sk-123abc/);
  assert.equal(JSON.parse(testResult.stdout).stats.calls, 0);
  assert.equal(run("calibrate", "missing", "--flip", "-m", "expect reply", "--contains", "secret").status, 0);
  assert.equal(run("test", "--recorded").status, 0);
  assert.equal(run("test", "--recorded", "--repeat", "3").status, 2);
});

test("limit fails closed without executing the CLI", async (t) => {
  const store = workspace(t);
  const model = new Codex(store.config, 0);
  await assert.rejects(model.query("never", {}, null), /call limit/);
  assert.equal(model.calls, 0);
});

test("re-flagging a patched request does not pin obsolete instructions in future cases", async (t) => {
  const store = workspace(t);
  const { flag } = await import("../dist/cases.js");
  store.write(".eval/rules/order.md", "Old rule.");
  const model = fake({ decision: () => answer("ok") });
  const local = await listen(store, model, { agent: "order", record: true, port: 0 });
  t.after(() => local.close());
  const response = await fetch(local.url + "/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer " + local.key },
    body: JSON.stringify(request()),
  });
  assert.equal(response.status, 200);
  await response.json();
  const actual = store.trace()[0].request;
  assert.match(actual.messages[0].content, /Old rule/);
  store.write(".eval/rules/order.md", "Updated rule.");
  const c = await flag(store, model, "last", "reply ok", { contains: "ok" });
  assert.doesNotMatch(c.request.messages[0].content, /Old rule/);
});

test("long-lived proxy separates anonymous requests and concurrent named tasks", async (t) => {
  const s = workspace(t);
  const server = await listen(s, fake({ decision: () => answer("ok") }), {
    agent: "shared",
    record: true,
    port: 0,
  });
  t.after(() => server.close());
  const send = async (name, task, parent) => {
    const headers = { authorization: "Bearer " + server.key };
    if (task) headers["X-Healer-Trace-Id"] = task;
    if (parent) headers["X-Healer-Parent-Span-Id"] = parent;
    const res = await fetch(server.url + "/chat/completions", {
      method: "POST",
      headers,
      body: JSON.stringify(request(name)),
    });
    await res.text();
    return {
      status: res.status,
      trace: res.headers.get("x-healer-trace-id"),
      span: res.headers.get("x-healer-span-id"),
    };
  };
  const one = await send("only one"),
    two = await send("only two");
  assert.notEqual(one.trace, two.trace);
  assert.equal(s.trace(one.trace).length, 1);
  assert.equal(s.trace(two.trace)[0].parent_span_id, undefined);
  const [a, b] = await Promise.all([send("a", "red"), send("b", "blue")]);
  assert.equal((await send("follow", "blue", a.span)).status, 400);
  await Promise.all([send("a again", "red", a.span), send("b again", "blue", b.span)]);
  for (const k of [a, b]) {
    const task = s.trace(k.trace);
    assert.equal(task.length, 2);
    assert.equal(task[1].parent_span_id, k.span);
  }
});

test("plain TS client calls do not silently share a trace", async (t) => {
  const s = workspace(t);
  const old = process.env.HEALER_ROOT;
  process.env.HEALER_ROOT = s.root;
  t.after(() => {
    if (old) process.env.HEALER_ROOT = old;
    else delete process.env.HEALER_ROOT;
  });
  const api = { create: async () => ({ choices: [{ message: { content: "ok" } }] }) };
  wrapOpenAI({ chat: { completions: api } });
  await Promise.all([api.create(request("one")), api.create(request("two"))]);
  assert.equal(s.trace().length, 1);
});

test("Pi records measured output tokens without filling in missing usage", (t) => {
  const store = workspace(t);
  const previous = process.env.HEALER_ROOT;
  process.env.HEALER_ROOT = store.root;
  const hooks = new Map();
  pi({ on: (name, fn) => hooks.set(name, fn) });
  try {
    const ctx = { cwd: store.root };
    hooks.get("agent_start")({}, ctx);
    for (const usage of [{ totalTokens: 117, output: 17 }, undefined]) {
      hooks.get("before_provider_request")({ payload: request() }, ctx);
      hooks.get("message_end")({
        message: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop", usage },
      });
    }
    const [first, second] = store.trace();
    assert.equal(first.response.tokens, 117);
    assert.equal(first.response.output_tokens, 17);
    assert.equal(second.response.output_tokens, undefined);
  } finally {
    hooks.get("session_shutdown")();
    if (previous === undefined) delete process.env.HEALER_ROOT;
    else process.env.HEALER_ROOT = previous;
  }
});

test("proxy redacts model-bound content and keeps originals local", async (t) => {
  const s = workspace(t);
  const m = fake({
    decision: (q) => {
      assert.doesNotMatch(JSON.stringify(q), /SAMPLE_SECRET|13800000000/);
      const manifest = JSON.parse(q.messages.at(-1).content);
      assert.equal(manifest.packageManager, "pnpm@11.9.0");
      assert.equal(manifest.dependency, "@example/cli@3.1.4");
      assert.deepEqual(manifest.contacts, ["<EMAIL>", "<EMAIL>", "<EMAIL>"]);
      return answer("ok");
    },
  });
  const local = await listen(s, m, { agent: "demo", record: true, port: 0 });
  t.after(() => local.close());
  const input = request("Cookie: session=SAMPLE_SECRET; extra=yes");
  input.user = "SAMPLE_SECRET";
  input.metadata = { client: "SAMPLE_SECRET" };
  input.extra_headers = { "X-Debug": "SAMPLE_SECRET" };
  input.messages.push({
    role: "tool",
    content: JSON.stringify({
      token: "SAMPLE_SECRET",
      phone: 13800000000,
      packageManager: "pnpm@11.9.0",
      dependency: "@example/cli@3.1.4",
      contacts: ["dev+build@example.org", "qa@1.2.3.example.com", "user@127.0.0.1"],
    }),
    tool_call_id: "t",
  });
  const res = await fetch(local.url + "/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer " + local.key },
    body: JSON.stringify(input),
  });
  assert.equal(res.status, 200, await res.text());
  assert.deepEqual(s.trace()[0].base_request, input);
  assert.doesNotMatch(JSON.stringify(s.trace()[0].request), /SAMPLE_SECRET|13800000000/);
});

test("proxy keeps a failed turn in the step numbering without exposing its error", async (t) => {
  const s = workspace(t);
  const m = fake({
    decision: (req) => {
      if (req.messages.at(-1).content === "first") throw new Error("token=FAKE_TOKEN");
      return answer("ok");
    },
  });
  const server = await listen(s, m, { agent: "tools", record: true, port: 0 });
  t.after(() => server.close());
  for (const question of ["first", "second"]) {
    const response = await fetch(server.url + "/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer " + server.key, "x-healer-trace-id": "job" },
      body: JSON.stringify(request(question)),
    });
    assert.equal(response.status, question === "first" ? 400 : 200);
    assert.doesNotMatch(await response.text(), /FAKE_TOKEN/);
  }
  assert.equal(s.trace("job").length, 2);
  const { flag } = await import("../dist/cases.js");
  const item = await flag(s, m, "job", "check second", { step: 2, contains: "ok" });
  assert.equal(item.source.span_id, s.trace("job")[1].span_id);
});
