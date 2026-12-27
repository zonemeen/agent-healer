import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import OpenAI from "openai";
import { zodResponseFormat } from "openai/helpers/zod";
import { z } from "zod";
import { wrapOpenAI } from "../dist/sdk.js";
import { workspace } from "./helpers.mjs";

const body = { model: "fixture", messages: [{ role: "user", content: "ready?" }] };
const content = '{"ready":true}';
const reply = {
  choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
  usage: { total_tokens: 12, completion_tokens: 4 },
};
const response = () => Response.json(reply, { headers: { "x-request-id": "req-1" } });

function mock(t, respond = response) {
  const store = workspace(t);
  const before = process.env.HEALER_ROOT;
  process.env.HEALER_ROOT = store.root;
  t.after(() => {
    if (before === undefined) delete process.env.HEALER_ROOT;
    else process.env.HEALER_ROOT = before;
  });
  const sent = [];
  const native = new OpenAI({
    apiKey: "test",
    baseURL: "https://fixture.invalid/v1",
    maxRetries: 0,
    fetch: async (_, init) => {
      sent.push(JSON.parse(init.body));
      return respond(sent.length);
    },
  });
  const client = wrapOpenAI(native);
  assert.equal(wrapOpenAI(client), native);
  const spans = () =>
    store.db
      .prepare("select data from spans")
      .all()
      .map((r) => JSON.parse(r.data));
  return { client, chat: client.chat.completions, spans, sent, store };
}

test("OpenAI JS preserves response helpers, parsing, identity and a single trace per logical request", async (t) => {
  const { chat, store, sent, spans } = mock(t);
  store.write(".eval/rules/main.md", "Use the application rule.");
  const override = { ...body, model: "alternate" };
  const pending = chat.create(body, { body: override });
  const { data, response, request_id } = await pending.withResponse();
  assert.equal(request_id, "req-1");
  assert.equal(response.bodyUsed, true);
  const [plain, caught, finalized] = await Promise.all([
    pending,
    pending.catch(() => null),
    pending.finally(() => {}),
  ]);
  assert.ok([plain, caught, finalized].every((x) => x === data));
  assert.equal(spans().length, 1);
  assert.deepEqual(spans()[0].request, sent[0]);
  assert.deepEqual(spans()[0].base_request, override);
  assert.equal(sent[0].messages[0].content, "Use the application rule.");
  const format = zodResponseFormat(z.object({ ready: z.boolean() }), "test");
  const parsed = await chat.parse({ ...body, response_format: format });
  assert.deepEqual(parsed.choices[0].message.parsed, { ready: true });
  assert.equal(parsed._request_id, "req-1");
  assert.equal(spans().length, 2);
  assert.ok(spans().every((s) => s.response.content === content && s.response.tokens === 12));
  assert.equal(sent.length, 2);
});

test("asResponse hands off headers before the body arrives and leaves the original readable", async (t) => {
  let stream;
  const { chat, spans } = mock(
    t,
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            stream = controller;
          },
        }),
      ),
  );
  const raw = await chat.create(body).asResponse();
  assert.equal(raw.bodyUsed, false);
  assert.equal(spans().length, 0);
  stream.enqueue(new TextEncoder().encode(JSON.stringify(reply)));
  stream.close();
  assert.deepEqual(await raw.json(), reply);
  for (let i = 0; i < 10 && !spans().length; i++) await setImmediate();
  assert.equal(spans().length, 1);
  assert.equal(spans()[0].response.content, content);
});

test("native SDK failures propagate once, including HTTP errors inside parse", async (t) => {
  const { chat, sent, spans } = mock(t, (n) =>
    n === 1
      ? Response.json({ error: { message: "invalid" } }, { status: 422 })
      : new Response("{bad", { headers: { "content-type": "application/json" } }),
  );
  const failed = chat.parse(body);
  const [first, second] = await Promise.all([failed.catch((e) => e), failed.withResponse().catch((e) => e)]);
  assert.ok(first instanceof OpenAI.UnprocessableEntityError);
  assert.equal(first, second);
  await assert.rejects(async () => await chat.create(body), SyntaxError);
  assert.equal(sent.length, 2);
  assert.equal(spans().length, 2);
  assert.ok(spans().every((s) => s.error && !s.response));
});

test("one SDK retry is one recorded decision and streaming is rejected before dispatch", async (t) => {
  const { chat, sent, spans } = mock(t, (n) =>
    n === 1
      ? Response.json({ error: { message: "busy" } }, { status: 500, headers: { "retry-after-ms": "1" } })
      : response(),
  );
  const data = await chat.create(body, { maxRetries: 1 });
  assert.equal(data._request_id, "req-1");
  await assert.rejects(async () => await chat.create({ ...body, stream: true }), /healer proxy/);
  assert.equal(sent.length, 2);
  assert.equal(spans().length, 1);
  assert.equal(spans()[0].response.content, content);
});

test("structured output rejected by the SDK still retains the underlying completion", async (t) => {
  const { chat, spans } = mock(t, () =>
    Response.json({
      ...reply,
      choices: [{ ...reply.choices[0], message: { role: "assistant", content: "{broken" } }],
    }),
  );
  const response_format = zodResponseFormat(z.object({ ready: z.boolean() }), "test");
  await assert.rejects(async () => await chat.parse({ ...body, response_format }), SyntaxError);
  assert.equal(spans().length, 1);
  assert.match(spans()[0].error, /SyntaxError/);
  assert.equal(spans()[0].response.content, "{broken");
  assert.equal(spans()[0].response.output_tokens, 4);
});

test("a failed raw recording warns without failing the caller", async (t) => {
  const { chat, store } = mock(t);
  const warn = t.mock.method(process, "emitWarning", () => {});
  const db = t.mock.method(store.constructor.prototype, "saveSpan", () => {
    throw new Error("synthetic failure");
  });
  const raw = await chat.create(body).asResponse();
  assert.deepEqual(await raw.json(), reply);
  for (let i = 0; i < 10 && !db.mock.callCount(); i++) await setImmediate();
  assert.equal(db.mock.callCount(), 1);
  assert.ok(warn.mock.calls.some((c) => String(c.arguments[0]).includes("Agent Healer could not save")));
});

test("preflight failures remain catchable, including SDK helpers, without sending the request", async (t) => {
  const { chat, sent, spans } = mock(t);
  const invalid = { ...body, messages: [] };
  const failed = chat.create(invalid);
  const error = await failed.catch((e) => e);
  assert.equal(error.name, "ZodError");
  await assert.rejects(failed.asResponse(), (e) => e === error);
  await assert.rejects(chat.parse(invalid).withResponse(), { name: "ZodError" });
  assert.equal(sent.length, 0);
  assert.deepEqual(spans(), []);
});
