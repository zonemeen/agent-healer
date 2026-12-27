import test from "node:test";
import assert from "node:assert/strict";
import { probe } from "../dist/probe.js";
import { audit } from "../dist/audit.js";
import { normalizeRecording } from "../dist/recordings.js";
import { workspace, fake, tool } from "./helpers.mjs";

const model = "fixture-model";
const names = ["read", "write"];
const base = {
  agent_id: "app",
  task_id: "download",
  expected_tools: names,
  checks: {
    must_call_before: { tool: "read", args: { path: "input" }, before_tool: "write" },
    must_call: [{ tool: "write", args: { path: "output" } }],
  },
};
const exchange = (error = false) => [
  {
    ...base,
    id: "request-1",
    protocol: "responses",
    request: {
      model,
      instructions: "Do not skip reading.",
      reasoning: { effort: "high" },
      parallel_tool_calls: false,
      tools: names.map((n) => ({ type: "function", ...tool(n).function })),
      input: [
        { role: "user", content: [{ type: "input_text", text: "Make a copy." }] },
        { type: "function_call", name: "read", call_id: "previous", arguments: '{"path":"input"}' },
        { type: "function_call_output", call_id: "previous", output: error ? "Error: unavailable" : "ok" },
      ],
      tool_choice: { type: "function", name: "write" },
    },
    response: {
      status: "completed",
      output: [
        { type: "reasoning" },
        { type: "function_call", name: "write", call_id: "next", arguments: '{"path":"output"}' },
      ],
      usage: { input_tokens: 8, output_tokens: 5 },
    },
  },
  {
    ...base,
    id: "request-2",
    protocol: "anthropic",
    request: {
      model,
      system: "Read first.",
      max_tokens: 80,
      tools: names.map((n) => ({ name: n, input_schema: tool(n).function.parameters })),
      tool_choice: { type: "tool", name: "write", disable_parallel_tool_use: true },
      messages: [
        { role: "user", content: "Make a copy." },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "previous", name: "read", input: { path: "input" } }],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "previous",
              is_error: error,
              content: [{ type: "text", text: "ok" }],
            },
          ],
        },
      ],
    },
    response: {
      role: "assistant",
      stop_reason: "tool_use",
      content: [{ type: "tool_use", id: "next", name: "write", input: { path: "output" } }],
      usage: { input_tokens: 4, output_tokens: 2, cache_read_input_tokens: 7 },
    },
  },
];

test("native records enforce the same tool, order and budget checks offline", async (t) => {
  const store = workspace(t);
  const m = fake();
  const ok = await audit(store, m, exchange());
  assert.deepEqual(
    ok.results.map((r) => [r.protocol, r.pass]),
    [
      ["responses", true],
      ["anthropic", true],
    ],
  );
  const failed = await audit(store, m, exchange(true), { against: exchange() });
  assert.deepEqual(failed.comparison.regressed.decisions, ["request-1", "request-2"]);
  assert.ok(failed.results.every((r) => r.stage === "outcome" && r.reasons[0].includes("before write")));
  store.config.max_tokens = 12;
  const capped = await audit(store, m, exchange());
  assert.ok(capped.results.every((r) => r.stage === "invariant" && r.reasons[0].includes("Token limit")));
  assert.equal(m.count, 0);
  assert.deepEqual(store.cases(), []);
});

test("text and parallel calls in the same historical turn use a single step", async (t) => {
  const store = workspace(t);
  const [a, b] = exchange();
  a.request.input.splice(
    1,
    0,
    { role: "assistant", content: [{ type: "input_text", text: "Reading" }] },
    { type: "reasoning" },
    { ...a.request.input[1], call_id: "parallel" },
  );
  a.request.input.push({ type: "function_call_output", call_id: "parallel", output: "ok" });
  b.request.messages[1].content.unshift(
    { type: "text", text: "Reading" },
    { ...b.request.messages[1].content[0], id: "parallel" },
  );
  b.request.messages[2].content.push({ type: "tool_result", tool_use_id: "parallel", is_error: false });
  for (const row of [a, b]) {
    const turns = normalizeRecording(row).request.messages.filter((m) => m.role === "assistant");
    assert.equal(turns.length, 1);
    assert.equal(turns[0].content, "Reading");
    assert.equal(turns[0].tool_calls.length, 2);
  }
  store.config.max_steps = 2;
  assert.equal((await audit(store, fake(), [a, b])).failed, false);
  store.config.max_steps = 1;
  const capped = await audit(store, fake(), [a, b]);
  assert.ok(capped.results.every((r) => r.reasons[0] === "Step limit exceeded"));
});

test("receipts preserve explicit error state and cannot certify partial results", async (t) => {
  const store = workspace(t);
  const [a, b] = exchange();
  a.request.input[2].status = "incomplete";
  await assert.rejects(audit(store, fake(), [a]));
  const receipt = b.request.messages[2].content[0];
  receipt.content = "Error budget remaining";
  assert.equal((await audit(store, fake(), [b])).failed, false);
  receipt.is_error = true;
  assert.equal((await audit(store, fake(), [b])).failed, true);
  assert.deepEqual(JSON.parse(normalizeRecording(b).request.messages.at(-1).content), {
    isError: true,
    content: receipt.content,
  });
  delete receipt.content;
  delete receipt.is_error;
  assert.equal((await audit(store, fake(), [b])).failed, true);
});

test("changes to generation settings prevent paired comparison", async (t) => {
  const store = workspace(t);
  for (const row of exchange()) {
    const changed = structuredClone(row);
    if (row.protocol === "responses") changed.request.top_p = 0.8;
    else changed.request.stop_sequences = ["DONE"];
    await assert.rejects(audit(store, fake(), [changed], { against: [row] }), /changed/);
    const weakened = structuredClone(row);
    row.request.tools[0].strict = true;
    weakened.request.tools[0].strict = false;
    await assert.rejects(audit(store, fake(), [weakened], { against: [row] }), /schema changed/);
  }
});

test("completed text only, never grade a partial or unsupported provider response", async (t) => {
  const store = workspace(t);
  const m = fake();
  const rows = [
    {
      id: "a",
      agent_id: "text",
      protocol: "responses",
      request: { model, input: "Status?" },
      response: {
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ready" }] }],
      },
      checks: { contains: ["ready"] },
    },
    {
      id: "b",
      agent_id: "text",
      protocol: "anthropic",
      request: { model, messages: [{ role: "user", content: "Status?" }] },
      response: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "ready" }] },
      checks: { contains: ["ready"] },
    },
  ];
  assert.equal((await audit(store, m, rows)).failed, false);
  const [a, b] = rows;
  const refusal = structuredClone(a);
  refusal.response.output[0].content = [{ type: "refusal", refusal: "I cannot help." }];
  assert.equal((await audit(store, m, [refusal])).results[0].stage, "outcome");
  refusal.checks = { contains: ["I cannot help."] };
  assert.equal((await audit(store, m, [refusal])).failed, false);
  for (const row of [
    { ...a, response: { ...a.response, status: "incomplete" } },
    { ...a, request: { ...a.request, previous_response_id: "other" } },
    {
      ...a,
      request: { model, input: [{ type: "message", role: "user", content: [{ type: "input_image" }] }] },
    },
    { ...a, response: { ...a.response, output: [...a.response.output, { type: "web_search_call" }] } },
    { ...b, response: { ...b.response, stop_reason: "max_tokens" } },
    { ...b, response: { ...b.response, stop_reason: "tool_use" } },
    { ...b, response: { ...b.response, content: [...b.response.content, { type: "image" }] } },
    { ...a, protocol: "other" },
    { ...b, replay: "codex-text" },
  ])
    await assert.rejects(audit(store, m, [row]));
  await assert.rejects(audit(store, m, rows, { save: "a", message: "Check status" }), /audit-only/i);
  assert.equal(m.count, 0);
  assert.equal(store.cases().length, 0);
});

test("pairing retains provider settings even when absent from the common message format", async (t) => {
  const s = workspace(t);
  const [a, b] = exchange();
  for (const [row, changed] of [
    [a, { text: { verbosity: "high" } }],
    [a, { reasoning: { effort: "high", summary: "auto" } }],
    [b, { thinking: { type: "enabled", budget_tokens: 1500 } }],
  ]) {
    const current = { ...row, request: { ...row.request, ...changed } };
    await assert.rejects(audit(s, fake(), [current], { against: [row] }), /changed/);
  }
});

test("probe uses normalized Responses and Anthropic turns without replaying providers", (t) => {
  const { summary } = probe(workspace(t), exchange());
  assert.equal(summary.decisions, 2);
  assert.deepEqual(summary.skipped, []);
  assert.deepEqual(summary.contract, { total: 4, rejected: 4 });
  assert.deepEqual(summary.format, { total: 2, accepted: 2 });
});
