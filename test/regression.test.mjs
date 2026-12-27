import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, readFileSync } from "node:fs";
import { judge, runCase } from "../dist/judge.js";
import { flag } from "../dist/cases.js";
import { heal, apply } from "../dist/heal.js";
import { bindingKey, prepare } from "../dist/assets.js";
import { workspace, request, answer, call, record, fake, plan, fixture, tool } from "./helpers.mjs";

const json = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const { review, negative, history } = json("./decisions.json");
const original = json("../docs/verification.json").clean_workspace_replay.data;
test("both archived runs pass and each of the nine targeted corruptions fails", async (t) => {
  const s = workspace(t);
  cpSync(new URL("../examples/verified/", import.meta.url), s.root, {
    recursive: true,
    filter: (f) => !String(f).includes("local.db"),
  });
  s.config = s.readConfig();
  const misses = [];
  const cases = s.cases();
  assert.equal(cases.length, 9);
  for (const c of cases) {
    const req = prepare(s, c.agent_id, c.request);
    for (const source of [original.find((x) => x.id === c.id), review[c.id]]) {
      const archived = fake({
        judge: ({ span_id }) => ({
          answers: source.evidence.map(({ yes, quote }) => ({ yes, quote, span_id })),
        }),
      });
      const r = await judge(s, archived, c, req, source.decision, undefined, true);
      assert.ok(r.pass, c.id + JSON.stringify(r.reasons));
    }
    const yes = fake({
      judge: ({ span_id }) => ({
        answers: review[c.id].evidence.map(({ yes, quote }) => ({ yes, quote, span_id })),
      }),
    });
    const r = await judge(s, yes, c, req, negative[c.id], undefined, true);
    if (r.pass || yes.count) misses.push(c.id);
  }
  assert.deepEqual(misses, []);
  const c = cases.find((x) => x.id === "version");
  assert.ok((await judge(s, fake(), c, c.request, answer("", [call("read", "./VERSION")]))).pass);
});

test("flag maps unambiguous literals to declared types and preserves legacy substring checks", async (t) => {
  const s = workspace(t),
    numeric = tool("stock", "amount");
  numeric.function.parameters.properties.amount.type = "integer";
  record(s, request("Need 35 items", [numeric]));
  const c = await flag(s, fake(), "last", "stock 必须传 amount=35");
  assert.deepEqual(c.checks.must_call, [{ tool: "stock", args: { amount: 35 } }]);
  assert.ok(!(await judge(s, fake(), c, c.request, answer("", [call("stock", 350, "amount")]))).pass);
  const old = fixture({ must_call: [{ tool: "read", args_match: "VERSION" }] });
  assert.ok((await judge(s, fake(), old, old.request, answer("", [call("read", "VERSION.old")]))).pass);
});

test("a positive verdict can't quote only the user question", async (t) => {
  const s = workspace(t),
    c = fixture({ rubric: ["Is the response blue?"] }, request("Please say blue"));
  const m = fake({ judge: ({ span_id }) => ({ answers: [{ yes: true, span_id, quote: "blue" }] }) });
  await assert.rejects(judge(s, m, c, c.request, answer("red")), /unverifiable/);
});

async function contextCase(s) {
  const req = { ...request(), messages: history };
  record(s, req, answer("", [call("read", "legacy.txt")]));
  return flag(s, fake(), "last", "Read the current version", {
    must: "read",
    args: "VERSION",
    id: "context",
  });
}
test("a recovered slice cannot give an irrelevant patch credit", async (t) => {
  const s = workspace(t);
  const c = await contextCase(s);
  const model = fake({
    doctor: () => plan("prompt", { rule: "Use polite greetings." }),
    decision: (req) => answer("", [call("read", req.messages.length === 4 ? "legacy.txt" : "VERSION")]),
  });
  const portable = { ...c, source: { ...c.source, span_id: "no-local-span" } };
  assert.ok((await runCase(s, model, portable)).pass);
  assert.equal((await runCase(s, model, c)).pass, false);
  const r = await heal(s, model, c.id, true);
  assert.equal(r.status, "rejected");
  assert.throws(() => apply(s));
});

test("restored history is identical for the baseline and the three trials", async (t) => {
  const s = workspace(t);
  const c = await contextCase(s),
    sizes = [];
  const m = fake({
    doctor: () => plan(),
    decision: (q) => {
      sizes.push(q.messages.length);
      const bad = q.messages.length === 4 && !q.messages[0].content.includes("Always check");
      return answer("", [call("read", bad ? "legacy.txt" : "VERSION")]);
    },
  });
  const r = await heal(s, m, c.id, true);
  assert.equal(r.status, "verified");
  assert.deepEqual(sizes, [4, 4, 4, 4]);
  assert.equal(r.context, "restored");
  assert.equal(r.reproduction.pass, false);
  assert.equal(r.remaining.length, 0);
});

test("a passing complete control clears pending approval even if the slice would fail", async (t) => {
  const s = workspace(t);
  const c = await contextCase(s);
  s.set("pending", { stale: true });
  const m = fake({
    decision: (q) => answer("", [call("read", q.messages.length === 4 ? "VERSION" : "legacy.txt")]),
  });
  const r = await heal(s, m, c.id, true);
  assert.equal(m.count, 1);
  assert.equal(r.context, "restored");
  assert.equal(r.reproduction.pass, true);
  assert.equal(r.status, "no-failure");
  assert.equal(r.attempts.length, 0);
  assert.equal(s.get("pending"), null);
  assert.throws(() => apply(s));
});

test("live test and repair restore a matching redacted receipt but honor an edited request", async (t) => {
  const s = workspace(t),
    q = request();
  q.messages.push(
    { role: "assistant", tool_calls: [{ id: "r", function: call() }] },
    {
      role: "tool",
      tool_call_id: "r",
      content: "a".repeat(4500) + " ANSWER reviewer@example.com " + "b".repeat(2000),
    },
  );
  record(s, q, answer("unknown"));
  const c = await flag(s, fake(), "last", "Check the receipt", { contains: "ANSWER" });
  assert.doesNotMatch(c.request.messages.at(-1).content, /ANSWER/);
  const m = fake({
    decision: ({ messages }) => {
      const text = messages.at(-1).content;
      assert.doesNotMatch(text, /reviewer@example/);
      return answer(text.includes("ANSWER <EMAIL>") ? "ANSWER" : "unknown");
    },
  });
  const result = await runCase(s, m, c);
  assert.ok(result.pass);
  assert.equal(result.context, "restored");
  const report = await heal(s, m, c.id);
  assert.equal(report.status, "no-failure");
  assert.deepEqual(
    report.baseline.map((r) => r.context),
    ["restored"],
  );
  assert.equal(m.count, 2);
  c.request.messages[1].content = "Use a different request";
  const edited = await runCase(s, m, c);
  assert.equal(edited.context, "slice");
  assert.equal(edited.pass, false);
});

test("changing a bound prompt keeps the original context and never overrides a curated template", async (t) => {
  const s = workspace(t);
  s.write(".eval/config.yaml", "prompts: {main: system.md}\n");
  s.config = s.readConfig();
  s.write("system.md", "Original instructions");
  const q = { ...request(), messages: structuredClone(history) };
  q.messages[0].content = "Prefix Original instructions suffix";
  record(s, q, answer());
  const c = await flag(s, fake(), "last", "Reply OK", { contains: "ok" });
  s.write("system.md", "Current instructions");
  const seen = [];
  const m = fake({
    decision: ({ messages }) => {
      seen.push([messages.length, messages[0].content]);
      return answer();
    },
  });
  assert.equal((await runCase(s, m, c)).context, "restored");
  s.unset(bindingKey(c));
  s.write("system.md", "Original instructions\n\nAdded rule");
  assert.equal((await runCase(s, m, c)).context, "restored");
  c.request.messages[0].content += " manual";
  assert.equal((await runCase(s, m, c)).context, "slice");
  assert.deepEqual(seen, [
    [4, "Prefix Current instructions suffix"],
    [4, "Prefix Original instructions\n\nAdded rule suffix"],
    [2, "Prefix Original instructions\n\nAdded rule suffix manual"],
  ]);
});

test("restoring prior messages never exports recorded file, image or audio payloads", async (t) => {
  const s = workspace(t);
  const q = request("Answer my question using the earlier text.");
  q.messages.splice(
    1,
    0,
    {
      role: "user",
      content: [
        { type: "text", text: "Read the earlier text." },
        { type: "file", file: { file_data: "FILE_CANARY" } },
        { type: "image_url", image_url: { url: "IMAGE_CANARY" } },
        { type: "input_audio", input_audio: { data: "AUDIO_CANARY" } },
      ],
    },
    { role: "assistant", content: "Received", audio: { data: "VOICE_CANARY" } },
  );
  const span = record(s, q, answer());
  const c = await flag(s, fake(), "last", "Check the answer", { rubric: ["Did it answer?"] });
  const m = fake({
    decision: (data) => {
      assert.match(JSON.stringify(data), /earlier text.*media omitted/);
      assert.doesNotMatch(JSON.stringify(data), /CANARY/);
      return answer();
    },
    judge: (data) => {
      assert.doesNotMatch(JSON.stringify(data), /CANARY/);
      return { answers: [{ span_id: data.span_id, yes: true, quote: "ok" }] };
    },
  });
  assert.equal((await runCase(s, m, c)).context, "restored");
  assert.ok((await runCase(s, m, c, { recorded: true, fresh: true })).pass);
  assert.match(JSON.stringify(s.span(span.span_id)), /FILE_CANARY/);
});

test("reported remaining failures are distinct from new regressions, and a tier change keeps history", async (t) => {
  const s = workspace(t);
  const a = record(s, request("target"), answer("bad")),
    b = record(s, request("other"), answer("bad"));
  const target = await flag(s, fake(), a.trace_id, "ok", { id: "target", contains: "ok" });
  const other = await flag(s, fake(), b.trace_id, "ok", { id: "other", contains: "ok" });
  const m = fake({
    doctor: () => plan(),
    decision: (q) =>
      answer(
        q.messages[1].content === "target" && q.messages[0].content.includes("Always check") ? "ok" : "bad",
      ),
  });
  const r = await heal(s, m, target.id, true);
  assert.equal(r.status, "verified");
  assert.deepEqual(r.remaining, ["other"]);
  assert.deepEqual(r.protected, []);
  const { passedKey } = await import("../dist/store.js");
  s.set(passedKey(other), true);
  s.saveCase({ ...other, tier: "full" }, true);
  const blocked = await heal(s, m, target.id, true);
  assert.equal(blocked.status, "rejected");
  assert.deepEqual(blocked.attempts[0].regressions, ["other"]);
  assert.throws(() => apply(s));
});

test("trace numbering survives errors, agent filtering, and ambiguous repeated tools", async (t) => {
  const s = workspace(t);
  const x = record(s, request(), answer(), { response: undefined, error: "simulated error" });
  const props = { trace_id: x.trace_id, agent_id: "child" };
  record(s, request("first"), answer("", [call()]), props);
  const last = record(s, request("second"), answer("", [call()]), props);
  await assert.rejects(flag(s, fake(), "last", "read requested", { must: "read", agent: "child" }), /2, 3/);
  const c = await flag(s, fake(), "last", "select child", { agent: "child", step: 3, must: "read" });
  assert.equal(c.source.step, 3);
  assert.equal(c.source.span_id, last.span_id);
  await assert.rejects(flag(s, fake(), "last", "bad", { step: 1, contains: "x" }), /Step/);
});

test("prior policy violations and failed prerequisites cannot pass on the next step", async (t) => {
  const s = workspace(t);
  const q = request();
  q.messages.push(
    { role: "assistant", tool_calls: [{ id: "a", function: call() }] },
    { role: "tool", tool_call_id: "a", content: '{"ok":false}' },
  );
  const c = fixture({ must_call_before: { tool: "read", before_tool: "edit" } }, q);
  assert.equal((await judge(s, fake(), c, q, answer("", [call("edit")]))).pass, false);
  q.messages[3].content = "ok";
  assert.equal((await judge(s, fake(), c, q, answer("", [call("edit")]))).pass, true);
  c.checks = { must_not_call: ["read"] };
  assert.equal((await judge(s, fake(), c, q, answer())).pass, false);
  s.config.deny_tools = ["read"];
  c.checks = { contains: ["ok"] };
  assert.equal((await judge(s, fake(), c, q, answer())).stage, "invariant");
});

test("recorded task sums usage across turns, checks elapsed time and catches omitted earlier steps", async (t) => {
  const s = workspace(t);
  const x = record(s, request(), { ...answer("", [call()]), tokens: 65, latency_ms: 65 }, { started: 100 });
  const last = record(
    s,
    request(),
    { ...answer(), tokens: 65, latency_ms: 65 },
    { started: 165, trace_id: x.trace_id },
  );
  const c = fixture({ contains: ["ok"] });
  c.source = { trace_id: x.trace_id, span_id: last.span_id, step: 2 };
  const recorded = () => runCase(s, fake(), c, { recorded: true });
  s.config.max_tokens = 100;
  assert.match((await recorded()).reasons.join(" "), /Token/);
  s.config.max_tokens = 150;
  s.config.max_latency_ms = 100;
  assert.match((await recorded()).reasons.join(" "), /Latency/);
  s.config.max_latency_ms = 150;
  assert.ok((await recorded()).pass);
  s.config.deny_tools = ["read"];
  assert.match((await recorded()).reasons.join(" "), /Denied/);
});

test("privacy: local original stays local, nested JSON and cookies are scrubbed on export and replay", async (t) => {
  const s = workspace(t);
  const q = request("Cookie: session=FAKE_COOKIE; second=FAKE_SECOND");
  const raw = JSON.stringify({ token: "FAKE_EMBEDDED", phone: 13900000000, valid: true });
  q.messages.push({ role: "tool", content: raw, tool_call_id: "a" });
  const span = record(s, q, answer("ok"));
  const c = await flag(s, fake(), "last", "redact", { contains: "ok" });
  const leaked = /FAKE_|13900000000/;
  assert.doesNotMatch(s.read(".eval/cases/" + c.id + ".yaml"), leaked);
  assert.equal(s.span(span.span_id).request.messages.at(-1).content, raw);
  assert.ok(JSON.parse(c.request.messages.at(-1).content).valid);
  await runCase(
    s,
    fake({
      decision: (q) => {
        assert.doesNotMatch(JSON.stringify(q), leaked);
        return answer();
      },
    }),
    c,
  );
});

test("candidate skill order matches disk and triggers use only actual user text", async (t) => {
  const s = workspace(t);
  const { propose } = await import("../dist/assets.js");
  const q = request("Check version release details.");
  const c = fixture({ must_call: ["read"] }, q);
  const [added, existing] = ["release", "version"]
    .map((trigger) => propose(s, c, plan("skill", { trigger, rule: "Rule for " + trigger })))
    .sort((a, b) => (a.file < b.file ? -1 : 1));
  s.write(existing.file, existing.after);
  const candidate = prepare(s, "main", q, added);
  s.write(added.file, added.after);
  assert.deepEqual(prepare(s, "main", q), candidate);
  s.write(".eval/skills/main/extra/SKILL.md", "---\ntrigger: [on, off, text]\n---\nUse toggle");
  for (const [input, hit] of [
    ["Turn ON", true],
    ["turn off", true],
    [[{ type: "text", text: "Hello" }], false],
  ]) {
    assert.equal(prepare(s, "main", request(input)).messages[0].content.includes("Use toggle"), hit);
  }
});

test("language rules stay project-local and preserve unrelated cases", async (t) => {
  const s = workspace(t);
  cpSync(new URL("../examples/skills/", import.meta.url), s.path(".eval/skills"), {
    recursive: true,
  });
  const qs = ["客户需要的对外端口", "公网访问地址", "查询服务内部监听端口"];
  for (const [i, q] of qs.entries())
    assert.equal(prepare(s, "pi", request(q)).messages[0].content.includes("deploy/ingress.json"), i !== 2);
  assert.equal(prepare(s, "elsewhere", request(qs[0])).messages[0].content, "Be accurate.");
});

test("15 cases at 32 calls fail before any inference and cannot create a patch", async (t) => {
  const s = workspace(t);
  for (let n = 0; n < 15; n++) s.saveCase({ ...fixture({ contains: ["ok"] }), id: "cost-" + n });
  const m = Object.assign(fake({ decision: () => answer() }), { limit: 32 });
  await assert.rejects(heal(s, m), /33.*32/);
  assert.equal(m.count, 0);
  assert.throws(() => apply(s));
});

test("a missing or failed tool result cannot authorize an edit", async (t) => {
  const s = workspace(t),
    req = request();
  const c = fixture({ must_call_before: { tool: "read", before_tool: "edit" } }, req);
  req.messages.push(
    { role: "assistant", tool_calls: [{ id: "a", function: call() }] },
    { role: "tool", tool_call_id: "a" },
  );
  for (const value of [
    undefined,
    [],
    [{ type: "text", text: "Error: file not found" }],
    '{"status":"failed"}',
  ]) {
    req.messages.at(-1).content = value;
    assert.equal((await judge(s, fake(), c, req, answer("", [call("edit")]))).pass, false);
  }
});

test("incomplete usage cannot claim trace coverage and an interrupted turn is reported", async (t) => {
  const s = workspace(t);
  const prior = record(s, request(), answer());
  const last = record(s, request(), answer(), { trace_id: prior.trace_id });
  const c = fixture({ contains: ["ok"] });
  c.source = { trace_id: last.trace_id, span_id: last.span_id, step: 2 };
  const replay = () => runCase(s, fake(), c, { recorded: true });
  assert.equal((await replay()).scope, "decision");
  record(s, request(), answer(), { trace_id: last.trace_id, response: undefined, error: "interrupted" });
  const result = await replay();
  assert.equal(result.pass, false);
  assert.match(result.reasons[0], /incomplete/i);
});

test("recorded task checks earlier edit order even when a later window omitted the violation", async (t) => {
  const s = workspace(t);
  const prior = record(s, request(), answer("", [call("edit")]));
  const last = record(s, request(), answer("", [call()]), { trace_id: prior.trace_id });
  const c = fixture({ must_call_before: { tool: "read", before_tool: "edit" } });
  c.source = { trace_id: last.trace_id, span_id: last.span_id, step: 2 };
  const result = await runCase(s, fake(), c, { recorded: true });
  assert.equal(result.pass, false);
  assert.match(result.reasons[0], /before/i);
});

test("recorded ordering applies only to the intended write, including earlier parallel calls", async (t) => {
  const s = workspace(t);
  for (const path of ["plan.json", "outputs/report.csv"]) {
    const req = request("report", [tool(), tool("edit"), tool("ask")]);
    const copy = record(s, req, answer("", [call("edit", path), call("ask")]));
    record(s, req, answer("", [call()]), { trace_id: copy.trace_id });
    req.messages.push(
      { role: "assistant", tool_calls: [{ id: "r", function: call() }] },
      { role: "tool", tool_call_id: "r", content: "data" },
    );
    const last = record(s, req, answer("", [call("edit", "outputs/report.csv")]), {
      trace_id: copy.trace_id,
    });
    const c = fixture(
      { must_call_before: { tool: "read", before_tool: "edit", before_args_match: "outputs/" } },
      req,
    );
    c.source = { trace_id: last.trace_id, span_id: last.span_id, step: 3 };
    const result = await runCase(s, fake(), c, { recorded: true });
    assert.equal(result.pass, path === "plan.json");
  }
});

test("redaction preserves tool schemas and removes sensitive transport details from the judge", async (t) => {
  const { scrub } = await import("../dist/privacy.js");
  const s = workspace(t);
  const q = request("Authorization: Basic SAMPLE_AUTH");
  q.metadata = { customer: "SAMPLE_ID" };
  q.extra_headers = { "X-Debug": "SAMPLE_DEBUG" };
  const object = { token: { type: "string" }, max_tokens: 500 };
  assert.deepEqual(JSON.parse(scrub(JSON.stringify(object), s.root)), object);
  record(s, q, answer());
  const c = await flag(s, fake(), "last", "answer", { rubric: ["Affirmative?"] });
  const judge = fake({
    judge: ({ span_id, ...info }) => {
      assert.doesNotMatch(JSON.stringify(info), /SAMPLE_/);
      return { answers: [{ yes: true, span_id, quote: "ok" }] };
    },
  });
  assert.ok((await runCase(s, judge, c, { recorded: true })).pass);
});

test("an interrupted candidate run invalidates an older pending patch", async (t) => {
  const s = workspace(t),
    c = await contextCase(s);
  s.set("pending", { stale: true });
  let n = 0;
  const m = fake({
    doctor: () => plan(),
    decision: () => {
      n++;
      if (n === 1) return answer("", [call("read", "legacy.txt")]);
      if (n === 4) throw new Error("interrupted");
      return answer("", [call()]);
    },
  });
  await assert.rejects(heal(s, m, c.id, true), /interrupted/);
  assert.equal(s.get("pending"), null);
  assert.throws(() => apply(s), /No verified/);
});

test("three recorded failing executions remain visible after the model drops earlier messages", async (t) => {
  const s = workspace(t);
  const first = record(s, request(), answer("", [call()]));
  for (let i = 0; i < 3; i++)
    record(s, undefined, undefined, {
      kind: "tool",
      trace_id: first.trace_id,
      name: "read",
      input: { path: "VERSION" },
      error: "not found",
      response: undefined,
    });
  const last = record(s, request(), answer(), { trace_id: first.trace_id });
  const c = fixture({ contains: ["ok"] });
  c.source = { trace_id: first.trace_id, span_id: last.span_id, step: 2 };
  const r = await runCase(s, fake(), c, { recorded: true });
  assert.equal(r.pass, false);
  assert.match(r.reasons.join(" "), /three times/);
});

test("a receipt alone does not prove the decision included the result", async (t) => {
  const store = workspace(t);
  const req = request("What is the version?");
  req.messages.push({ role: "tool", content: "Version 42" });
  const c = fixture({ rubric: ["Does the answer mention the version?"] }, req);
  const model = fake({
    judge: ({ span_id }) => ({ answers: [{ span_id, yes: true, quote: "Version 42" }] }),
  });
  await assert.rejects(judge(store, model, c, req, answer("Not available")), /unverifiable/);
  assert.equal((await judge(store, model, c, req, answer("Version 42"))).pass, true);
});

test("restoring a recorded conversation preserves previously earned regression protection", async (t) => {
  const s = workspace(t);
  const example = await contextCase(s);
  const { passedKey } = await import("../dist/store.js");
  s.set(passedKey(example), true);
  record(s, request("another task"), answer("wrong"));
  await flag(s, fake(), "last", "Answer OK", { id: "other", contains: "OK" });
  const m = fake({
    doctor: () => plan(),
    decision: (q) =>
      answer(
        q.messages.at(-1).content === "another task" && q.messages[0].content.includes("Always check")
          ? "OK"
          : "wrong",
      ),
  });
  const r = await heal(s, m, "other", true);
  assert.deepEqual(r.protected, [example.id]);
  assert.equal(r.status, "rejected");
  assert.throws(() => apply(s));
});

test("a copy of the training request is not an independent holdout", async (t) => {
  const s = workspace(t);
  const c = fixture({ contains: ["one"] });
  s.saveCase(c);
  s.saveCase({ ...c, id: "second", tier: "holdout", checks: { contains: ["two"] } });
  const model = fake();
  await assert.rejects(heal(s, model), /duplicate holdout/i);
  assert.equal(model.count, 0);
  s.saveCase(
    {
      ...c,
      id: "second",
      tier: "holdout",
      agent_id: "other",
      request: {
        ...c.request,
        model: "original-model",
        stream: true,
        stream_options: { include_usage: true },
      },
    },
    true,
  );
  await assert.rejects(heal(s, model), /duplicate holdout/i);
  assert.equal(model.count, 0);
});

test("tool spans and model calls enforce the same limits on named arguments", async (t) => {
  const s = workspace(t);
  const outside = { path: "../other" };
  const inside = { path: "relative.txt" };
  for (const [source, input, blocked] of [
    ["ts", [outside], true],
    ["ts", [outside, "title"], true],
    ["ts", [inside], false],
    ["ts", ["../untyped"], false],
    ["python", { args: [], kwargs: outside }, true],
    ["python", { args: ["title"], kwargs: outside }, true],
    ["python", { args: [], kwargs: inside }, false],
    ["python", { args: [outside], kwargs: {} }, true],
    ["python", { args: [outside], kwargs: { title: "report" } }, true],
    ["pi", outside, true],
    ["langchain", inside, false],
    ["external", { args: [], kwargs: outside }, false],
  ]) {
    const first = record(s, request(), { ...answer(), tokens: 2, latency_ms: 1 });
    const properties = { trace_id: first.trace_id };
    record(s, undefined, undefined, {
      ...properties,
      kind: "tool",
      source,
      name: "edit",
      input,
      output: "ok",
    });
    const last = record(s, request(), { ...answer(), tokens: 2, latency_ms: 1 }, properties);
    const c = fixture({ contains: ["ok"] });
    c.source = { ...properties, span_id: last.span_id, step: 2 };
    const result = await runCase(s, fake(), c, { recorded: true });
    assert.equal(result.pass, !blocked, source + JSON.stringify(input));
    if (blocked) assert.deepEqual(result.reasons, ["Write outside workspace"]);
  }
});

test("retry counts follow the agent instance across steps and interleaved branches", async (t) => {
  const s = workspace(t);
  async function grade(branches) {
    const first = record(s);
    const { trace_id } = first;
    const owners = new Map();
    for (const branch of new Set(branches)) {
      owners.set(
        branch,
        record(s, undefined, undefined, { trace_id, kind: "agent", agent_id: "worker" }).span_id,
      );
    }
    for (const branch of branches) {
      const info = { trace_id, agent_id: "worker", parent_span_id: owners.get(branch) };
      const llm = record(s, request(), answer("", [call()]), info);
      record(s, undefined, undefined, {
        ...info,
        kind: "tool",
        name: "read",
        input: { path: "VERSION" },
        output: { ok: false },
        parent_span_id: llm.span_id,
      });
    }
    const last = record(s, request(), answer(), { trace_id });
    const c = fixture({ contains: ["ok"] });
    c.source = { trace_id, span_id: last.span_id, step: branches.length + 2 };
    return runCase(s, fake(), c, { recorded: true });
  }
  assert.ok((await grade(["first", "second", "third"])).pass);
  assert.match((await grade(["a", "b", "a", "b", "a"])).reasons[0], /three times/);
});

test("complete trace steps do not also charge seeded assistant history", async (t) => {
  const s = workspace(t);
  const req = request();
  req.messages.unshift(
    { role: "assistant", content: "prior example" },
    { role: "assistant", content: "response" },
  );
  const d = { ...answer(), tokens: 1, latency_ms: 5 };
  const first = record(s, req, d);
  const last = record(s, req, d, { trace_id: first.trace_id });
  const c = fixture({ contains: ["ok"] }, req);
  c.source = { trace_id: first.trace_id, span_id: last.span_id, step: 2 };
  s.config.max_steps = 2;
  const result = await runCase(s, fake(), c, { recorded: true });
  assert.equal(result.scope, "recorded-trace");
  assert.equal(result.usage.steps, 2);
  assert.ok(result.pass);
  assert.equal((await judge(s, fake(), c, req, d)).pass, false);
  s.config.max_steps = 1;
  assert.equal((await runCase(s, fake(), c, { recorded: true })).stage, "invariant");
  const agent = record(s, undefined, undefined, { kind: "agent" });
  const one = record(s, req, answer(), { trace_id: agent.trace_id, parent_span_id: agent.span_id });
  c.source = { trace_id: one.trace_id, span_id: one.span_id, step: 1 };
  assert.ok((await runCase(s, fake(), c, { recorded: true })).pass);
  const two = record(s, req, d, { trace_id: agent.trace_id, parent_span_id: agent.span_id });
  c.source = { trace_id: two.trace_id, span_id: two.span_id, step: 2 };
  s.config.max_steps = 2;
  const partial = await runCase(s, fake(), c, { recorded: true });
  assert.equal(partial.usage.tokens, undefined);
  assert.equal(partial.scope, "decision");
  assert.ok(partial.pass);
});

test("overlapping tool failures and serial host retries in one model turn are distinct", async (t) => {
  const s = workspace(t);
  for (const [starts, pass] of [
    [[1, 2, 3], true],
    [[1, 4, 7], false],
    [[1, 2, 6, 9], false],
  ]) {
    const first = record(s);
    const { trace_id } = first;
    for (const started of starts)
      record(s, undefined, undefined, {
        trace_id,
        kind: "tool",
        name: "lookup",
        input: { q: "abc" },
        output: { ok: false },
        started,
        ended: started + 3,
        parent_span_id: first.span_id,
      });
    const c = fixture({ contains: ["ok"] });
    c.source = { trace_id, span_id: first.span_id, step: 1 };
    assert.equal((await runCase(s, fake(), c, { recorded: true })).pass, pass);
  }
});

test("parallel tool calls in a single turn are not sequential retries", async (t) => {
  const s = workspace(t);
  const req = request();
  const ids = ["one", "two", "three"];
  req.messages.push({ role: "assistant", tool_calls: ids.map((id) => ({ id, function: call() })) });
  for (const id of ids) req.messages.push({ role: "tool", tool_call_id: id, content: "failed" });
  assert.ok((await judge(s, fake(), fixture({ contains: ["ok"] }), req, answer())).pass);
});

test("a reused tool ID resolves to its own turn when checking failed retries", async (t) => {
  const s = workspace(t);
  const req = request();
  for (let i = 0; i < 3; i++)
    req.messages.push(
      { role: "assistant", tool_calls: [{ id: "local-1", function: call() }] },
      { role: "tool", tool_call_id: "local-1", content: "failed" },
    );
  const grade = () => judge(s, fake(), fixture({ contains: ["ok"] }), req, answer());
  assert.match((await grade()).reasons.join(" "), /three times/);
  req.messages.at(-4).tool_calls[0].function = call("read", "README");
  assert.ok((await grade()).pass);
});
