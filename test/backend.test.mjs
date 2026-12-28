import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { promisify } from "node:util";
import { call, plan, request } from "./helpers.mjs";

const cli = fileURLToPath(new URL("../bin/healer", import.meta.url));
const sdk = new URL("../dist/sdk.js", import.meta.url).href;
const exec = promisify(execFile);
const secret = "dedicated-eval-test-credential";
const ambient = "unrelated-app-credential";
const completion = (content, tools) => ({
  choices: [
    {
      message: { role: "assistant", content, tool_calls: tools },
      finish_reason: tools ? "tool_calls" : "stop",
    },
  ],
  usage: { prompt_tokens: 4, completion_tokens: 2 },
});
const json = (data) => completion(JSON.stringify(data));

async function setup(t, respond) {
  const root = mkdtempSync(join(tmpdir(), "healer-local-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sent = [];
  const server = createServer(async (req, res) => {
    const pieces = [];
    for await (const chunk of req) pieces.push(chunk);
    const body = JSON.parse(Buffer.concat(pieces).toString());
    sent.push({ path: req.url, auth: req.headers.authorization, body });
    const value = respond?.(body, res);
    if (value) res.end(JSON.stringify(value));
    else if (!respond) res.writeHead(400).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
    for (const { path, auth, body } of sent) {
      assert.match(path, /^\/v[12]\/chat\/completions$/);
      assert.equal(auth, "Bearer " + secret);
      assert.equal(body.stream, false);
      assert.ok(!JSON.stringify(body).includes(secret) && !JSON.stringify(body).includes(ambient));
    }
    for (const file of [".eval/config.yaml", ".eval/local.db", ".eval/local.db-wal"]) {
      const path = join(root, file);
      if (existsSync(path)) assert.ok(!readFileSync(path).includes(secret), file);
    }
  });
  const base = "http://127.0.0.1:" + server.address().port;
  const env = {
    PATH: "",
    HEALER_ROOT: root,
    HEALER_BACKEND: "openai",
    HEALER_OPENAI_API_KEY: secret,
    HEALER_OPENAI_MODEL: "fixture-small",
    HEALER_OPENAI_BASE_URL: base + "/v1/",
    OPENAI_BASE_URL: base + "/app",
    OPENAI_API_KEY: ambient,
  };
  async function run(args, status = 0, override = {}) {
    const r = await exec(process.execPath, [cli, ...args], {
      env: { ...env, ...override },
      cwd: root,
      timeout: 15000,
    }).catch((e) => e);
    assert.ok(![secret, ambient].some((key) => (r.stdout + r.stderr).includes(key)));
    assert.ok(!r.killed, "CLI did not exit promptly");
    assert.equal(r.code ?? 0, status, r.stderr + r.stdout);
    return r;
  }
  const report = async (args, status = 0, override) =>
    JSON.parse((await run([...args, "--json"], status, override)).stdout);
  async function save(item = {}, status = 0) {
    const row = {
      id: "status",
      agent_id: "checker",
      request: request("Report status", []),
      response: { content: "READY", calls: [] },
      checks: { contains: ["READY"] },
      ...item,
    };
    writeFileSync(join(root, "run.json"), JSON.stringify([row]));
    const result = await report(
      ["audit", "run.json", "--save", row.id, "-m", "Require the current status"],
      status,
    );
    assert.equal(result.stats.calls, 0);
  }
  return { env, root, base, sent, run, report, save };
}

test("offline works with no Codex executable, blocks inference and keeps recording local", async (t) => {
  const { root, env, report, run, sent } = await setup(t);
  env.HEALER_BACKEND = "offline";
  assert.equal((await report(["doctor"])).data.at(-1).name, "offline");
  assert.equal((await report(["doctor", "--live"], 2)).data.at(-1).status, "error");
  assert.equal(existsSync(join(root, ".eval")), false);
  const example = ".eval/example.json";
  assert.equal((await report(["init", "--example"])).stats.backend, "offline");
  assert.equal((await report(["probe", example])).stats.calls, 0);
  assert.equal((await report(["audit", example, "--save", "quantity", "-m", "verify count"])).stats.calls, 0);
  assert.equal((await report(["test", "quantity", "--recorded"])).stats.calls, 0);
  await exec(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { wrapOpenAI } from "` +
        sdk +
        `";
    const api = {create: async ({messages})=>({choices:[{message:{content:"READY "+messages[0].content}}]})};
    wrapOpenAI({chat:{completions:api}});
    const key=process.env.HEALER_OPENAI_API_KEY;
    const result=await api.create({messages:[{role:"user",content:key}]});
    if(result.choices[0].message.content!=="READY "+key)process.exit(1);
  `,
    ],
    { cwd: root, env },
  );
  assert.equal((await report(["trace"])).data[0].response.content, "READY <SECRET>");
  await run(["flag", "last", "--id", "plain", "--contains", "READY", "-m", "status"]);
  await run(["test", "plain", "--recorded"]);
  await run(["flag", "last", "--id", "semantic", "--rubric", "Ready?", "-m", "status"]);
  for (const args of [
    ["test", "semantic", "--recorded"],
    ["test"],
    ["heal", "--recorded"],
    ["flag", "last", "-m", "Interpret me"],
    ["proxy"],
  ]) {
    assert.match((await run(args, 2)).stderr, /Offline mode/);
  }
  assert.equal(sent.length, 0);
});

test("doctor validates only the selected backend and never requests a completion", async (t) => {
  const { root, report, run, sent, base } = await setup(t);
  for (const args of [["doctor"], ["doctor", "--live"]]) {
    const result = await report(args);
    assert.equal(result.stats.calls, 0);
    assert.equal(result.data.at(-1).name, "openai");
    assert.ok(!JSON.stringify(result).includes(base));
  }
  for (const override of [
    { HEALER_BACKEND: "unknown" },
    { HEALER_OPENAI_API_KEY: undefined },
    { HEALER_OPENAI_MODEL: " " },
    ...[
      undefined,
      "http://example.com/v1",
      "https://x:" + secret + "@example.com/v1",
      base + "/v1?",
      base + "/v1#x",
    ].map((HEALER_OPENAI_BASE_URL) => ({ HEALER_OPENAI_BASE_URL })),
  ])
    await run(["doctor", "--live"], 2, override);
  assert.equal(existsSync(join(root, ".eval")), false);
  const fallback = await report(["doctor"], 0, { HEALER_BACKEND: undefined });
  assert.equal(fallback.data.at(-1).name, "codex");
  assert.equal(fallback.data.at(-1).status, "warn");
  await run(["init", "--example"], 0, { HEALER_OPENAI_API_KEY: undefined });
  await run(["audit", ".eval/example.json"], 0, { HEALER_OPENAI_API_KEY: undefined });
  await run(["test"], 2, { HEALER_OPENAI_API_KEY: undefined });
  assert.equal(sent.length, 0);
});

test("explicit endpoint handles function decisions, evidence grading and feedback without Codex", async (t) => {
  const { save, report, run, sent, base } = await setup(t, (body) => {
    if (!body.response_format) return completion(null, [{ type: "function", function: call() }]);
    const input = JSON.parse(body.messages.at(-1).content);
    if (input.questions) return json({ answers: [{ yes: true, span_id: input.span_id, quote: "READY" }] });
    return json({
      step: 1,
      tool: "",
      args_match: "",
      before_tool: "",
      forbid: "",
      contains: "READY",
      rubric: [],
    });
  });
  await save({
    request: { ...request(), stream: true, stream_options: { include_usage: true } },
    checks: { must_call: ["read"] },
    response: { content: "", calls: [call()] },
  });
  const result = await report(["test", "status"]);
  assert.equal(result.stats.backend, "openai");
  assert.equal(result.stats.model, "fixture-small");
  assert.equal(result.stats.effort, undefined);
  assert.equal(result.stats.tokens, 6);
  assert.deepEqual(result.data[0].decision.calls, [call()]);
  assert.deepEqual(sent[0].body.tools, request().tools);
  assert.equal(sent[0].body.model, "fixture-small");
  assert.equal(sent[0].body.stream_options, undefined);
  assert.equal(sent[0].body.reasoning_effort, undefined);
  await save({ id: "signal" });
  const flagged = await report(["flag", "last", "--id", "inferred", "-m", "Report readiness"]);
  assert.deepEqual(flagged.data.checks.contains, ["READY"]);
  assert.equal(flagged.stats.calls, 1);
  assert.deepEqual(sent[1].body.response_format, { type: "json_object" });
  await run(["flag", "last", "--id", "semantic", "--rubric", "Is the item ready?", "-m", "status"]);
  const grade = ["test", "semantic", "--recorded"];
  const graded = await report(grade);
  assert.equal(graded.stats.calls, 1);
  assert.equal(graded.data[0].evidence[0].quote, "READY");
  assert.equal((await report(grade)).stats.calls, 0);
  assert.equal((await report(grade, 0, { HEALER_OPENAI_MODEL: "fixture-large" })).stats.calls, 1);
  assert.equal((await report(grade, 0, { HEALER_OPENAI_BASE_URL: base + "/v2" })).stats.calls, 1);
  assert.match((await run(grade, 2, { HEALER_BACKEND: "offline" })).stderr, /Offline mode/);
  assert.equal(sent.length, 5);
});

test("repair uses a live control and three trials, then rejects approval under a different endpoint or model", async (t) => {
  const rule = "When reporting status, include its exact label.";
  const { root, run, report, save, sent, base } = await setup(t, (body) => {
    if (body.response_format) return json(plan("prompt", { rule }));
    return completion(
      body.messages.some((m) => m.role === "system" && m.content.includes(rule)) ? "READY" : "pending",
    );
  });
  await save({ response: { content: "pending", calls: [] } }, 1);
  const args = ["heal", "status", "--recorded", "--max-calls"];
  assert.match((await run([...args, "4"], 2)).stderr, /at least 5/);
  assert.equal(sent.length, 0);
  const result = await report([...args, "5"]);
  assert.equal(result.stats.calls, 5);
  assert.equal(result.data.status, "verified");
  assert.equal(result.data.reproduction.pass, false);
  assert.equal(result.data.attempts[0].trials.length, 3);
  for (const override of [
    { HEALER_OPENAI_MODEL: "other" },
    { HEALER_OPENAI_BASE_URL: base + "/v2" },
    { HEALER_BACKEND: "codex" },
  ])
    assert.match((await run(["apply"], 2, override)).stderr, /changed after verification/);
  assert.equal(existsSync(join(root, ".eval/rules/checker.md")), false);
  const applied = await report(["apply"]);
  assert.equal(readFileSync(join(root, applied.data.file), "utf8").trim(), rule);
  assert.equal(sent.length, 5);
  assert.equal((await report(["test", "status"])).data[0].pass, true);
});

test("proxy relays buffered SSE, advertises the configured model and keeps upstream authorization private", async (t) => {
  const { run, report, sent } = await setup(t, () => completion("READY"));
  const child = `
    import assert from "node:assert/strict";
    const {HEALER_OPENAI_API_KEY,OPENAI_BASE_URL,OPENAI_API_KEY,HEALER_MODEL}=process.env;
    assert.equal(HEALER_OPENAI_API_KEY,undefined);
    assert.equal(HEALER_MODEL,"fixture-small");
    const headers={authorization:"Bearer "+OPENAI_API_KEY};
    const models=await (await fetch(OPENAI_BASE_URL+"/models",{headers})).json();
    assert.equal(models.data[0].id,HEALER_MODEL);
    const res=await fetch(OPENAI_BASE_URL+"/chat/completions",{
      method:"POST",headers,
      body:JSON.stringify({stream:true,model:"source-model",messages:[{role:"user",content:"status"}]})
    });
    assert.equal(res.status,200);
    const text=await res.text();
    assert.ok(text.includes("data: [DONE]")&&text.includes("READY")&&text.includes(HEALER_MODEL));
  `;
  await run(["proxy", "--", process.execPath, "--input-type=module", "-e", child]);
  assert.equal(sent.length, 1);
  const { data } = await report(["trace"]);
  assert.equal(data[0].base_request.model, "source-model");
  assert.equal(data[0].request.model, "fixture-small");
  assert.equal(data[0].response.content, "READY");
});

test("failed and incomplete responses, redirects and timeouts never leak data or fall back", async (t) => {
  let respond;
  const { run, save, sent, root, base } = await setup(t, (_, res) => respond(res));
  await save();
  const examples = [
    [
      (res) => {
        res.writeHead(429).end(secret);
      },
      /HTTP 429/,
    ],
    [
      (res) => {
        res.writeHead(307, { location: base + "/app" }).end();
      },
      /request failed/,
    ],
    [
      (res) => {
        res.end("invalid " + secret);
      },
      /invalid JSON/,
    ],
    [() => ({ choices: [{ message: { content: secret }, finish_reason: "length" }] }), /one complete/],
    [() => completion(null), /Incomplete/],
    [() => completion("READY " + secret), /credential/],
  ];
  for (const [i, [fn, reason]] of examples.entries()) {
    respond = fn;
    assert.match((await run(["test"], 2)).stderr, reason);
    assert.equal(sent.length, i + 1);
  }
  respond = () => completion('{"incomplete":true}');
  assert.match((await run(["flag", "last", "-m", "Model should decide"], 2)).stderr, /required JSON/);
  respond = () => undefined;
  writeFileSync(join(root, ".eval/config.yaml"), "timeout_ms: 150\n");
  assert.match((await run(["test"], 2)).stderr, /timed out/);
});

test("incompatible native text recordings remain offline-auditable without sending chat traffic", async (t) => {
  const { run, save, sent } = await setup(t);
  const { messages, model } = request();
  await save({ request: { model, messages, reasoning_effort: "high" }, replay: "codex-text" });
  await save({ id: "chat" });
  await run(["test", "--recorded"]);
  assert.match((await run(["test"], 2)).stderr, /Codex backend/);
  assert.match((await run(["heal", "chat"], 2)).stderr, /Codex backend/);
  assert.match((await run(["test", "chat"], 2, { HEALER_BACKEND: undefined })).stderr, /Codex CLI not found/);
  await save({ id: "multiple", request: { messages, n: 2 } });
  assert.match((await run(["test", "multiple"], 2)).stderr, /one completion/);
  await save({ id: "storage", request: { messages, store: true } });
  assert.match((await run(["test", "storage"], 2)).stderr, /storage/);
  assert.equal(sent.length, 0);
});

test("live repeats measure independent trials, preserve explicit costs and compare named models", async (t) => {
  let attempt = 0;
  const { root, report, run, save, sent } = await setup(t, ({ model }) => {
    const small = model === "fixture-small";
    const result = completion(small && ++attempt === 2 ? "pending" : "READY");
    if (model === "unknown-usage") delete result.usage;
    else result.usage.cost_usd = small ? 0.01 : 0.02;
    return result;
  });
  await save();
  const runModel = (model, status = 0) =>
    report(["test", "status", "--repeat", "3", "--out", model + ".json"], status, {
      HEALER_OPENAI_MODEL: model,
    });
  const first = await runModel("fixture-small", 1);
  assert.equal(first.stats.calls, 3);
  assert.equal(first.summary.trials.passed, 2);
  assert.deepEqual(first.summary.unstable, ["status"]);
  assert.equal(first.summary.usage.tokens.total, 18);
  assert.equal(first.summary.usage.cost_usd.total, 0.03);
  const next = await runModel("fixture-large");
  assert.equal(next.summary.consistent.passed, 1);
  const compare = ["compare", "fixture-small.json", "fixture-large.json"];
  await run(compare, 2);
  const allowed = [...compare, "--allow-model-change"];
  assert.deepEqual((await report(allowed)).improved.decisions, ["status/status"]);
  const limited = await report([...allowed, "--max-increase", "cost_usd=10%"], 1);
  assert.deepEqual(limited.exceeded, ["cost_usd"]);
  assert.equal(limited.usage.cost_usd.change_pct, 100);
  const absent = await runModel("unknown-usage");
  assert.equal(absent.stats.tokens, undefined);
  assert.equal(absent.summary.usage.tokens, undefined);
  assert.equal(absent.summary.usage.cost_usd, undefined);
  const missing = ["compare", "fixture-large.json", "unknown-usage.json", "--allow-model-change"];
  assert.ok((await report(missing, 1)).regressed.usage.includes("status/cost_usd"));
  await run([...missing, "--max-increase", "cost_usd=0%"], 2);
  await run(["test", "--out", "missing-directory/result.json"], 2);
  assert.equal(sent.length, 9);
  const saved = readFileSync(join(root, "fixture-small.json"), "utf8");
  assert.doesNotMatch(saved, /pending|READY|Report status|credential|127\.0\.0\.1/);
});

test("heal --verify-tasks relays the actual SDK request, enforces task checks, and applies without rerunning", async (t) => {
  const rule = "When reporting status, include its exact label.";
  const { root, run, report, save, sent } = await setup(t, (body) => {
    if (body.response_format) return json(plan("prompt", { rule }));
    return completion(
      body.messages.some((m) => m.role === "system" && m.content.includes(rule)) ? "READY" : "pending",
    );
  });
  await save({ task_id: "ticket", response: { content: "pending", calls: [] } }, 1);
  const tasks = join(root, "tasks.jsonl");
  const row = { task_id: "ticket", input: "private-worker-input", expected: { state: "READY" } };
  writeFileSync(tasks, JSON.stringify(row));
  writeFileSync(
    join(root, "worker.mjs"),
    `
    import {wrapOpenAI} from "${sdk}";
    import {readFileSync} from "node:fs";
    const task=JSON.parse(readFileSync(0,"utf8"));
    const env=process.env;
    if (env.HEALER_OPENAI_API_KEY || env.CODEX_API_KEY || env.HEALER_PROXY_KEY ||
        task.expected || env.HEALER_MODEL !== "fixture-small") process.exit(4);
    const api={async create(r) {
      const payload=env.STRIP ? {messages:r.messages.filter(m=>m.role!=="system")} : r;
      const res=await fetch(env.OPENAI_BASE_URL+"/chat/completions",{
        method:"POST",headers:{authorization:"Bearer "+env.OPENAI_API_KEY},body:JSON.stringify(payload)
      });
      if(env.SWALLOW) await fetch(env.OPENAI_BASE_URL+"/chat/completions",{
        method:"POST",headers:{authorization:"Bearer "+env.OPENAI_API_KEY},body:JSON.stringify(payload)
      });
      if(!res.ok) process.exit(7);
      return await res.json();
    }};
    if(env.LATE) await api.create({messages:[{role:"user",content:task.input}]});
    if(!env.SKIP) wrapOpenAI({chat:{completions:api}});
    const value=await api.create({messages:[{role:"user",content:task.input}]});
    console.log(JSON.stringify({actual:{state:env.SKIP || env.STRIP ? "READY" : value.choices[0].message.content}}));
  `,
  );
  const args = ["heal", "status", "--verify-tasks", "tasks.jsonl", "--recorded", "--json"];
  const command = ["--", process.execPath, "worker.mjs"];
  for (const invalid of [
    args,
    ["heal", "status", ...command],
    ["heal", "--verify-tasks", "tasks.jsonl", ...command],
    ["test", "status", "--verify-tasks", "tasks.jsonl", ...command],
    ["heal", "status", "--timeout-ms", "2"],
  ])
    await run(invalid, 2);
  await run([...args, "--max-calls", "5", ...command], 2);
  assert.equal(sent.length, 0);
  const once = async (code, env) => {
    const budget = env.LATE ? 7 : 6;
    const r = await run([...args, "--max-calls", String(budget), ...command], code, env);
    assert.doesNotMatch(r.stdout, /private-worker-input|private-target|worker.mjs/);
    const { data, stats } = JSON.parse(r.stdout);
    assert.equal(stats.calls, budget);
    assert.equal(data.verification.target, "ticket");
    return data;
  };
  for (const env of [{ SKIP: "1" }, { STRIP: "1" }, { LATE: "1" }]) {
    const skipped = await once(1, env);
    assert.equal(skipped.verification.loaded, false);
    assert.equal(skipped.verification.trials[0].pass, true);
    assert.equal(skipped.diff, undefined);
    await run(["apply"], 2);
  }
  const swallowed = await run([...args, "--max-calls", "6", ...command], 2, { SWALLOW: "1" });
  assert.match(swallowed.stderr, /verification model call failed/);
  await run(["apply"], 2);
  writeFileSync(tasks, JSON.stringify({ ...row, expected: { state: "private-target" } }));
  const failed = await run([...args.filter((v) => v !== "--json"), ...command], 1);
  assert.match(failed.stdout, /FAIL ticket · state/);
  assert.doesNotMatch(failed.stdout, /private-target|run healer apply/);
  await run(["apply"], 2);
  writeFileSync(tasks, JSON.stringify(row));
  const ready = await once(0, { CODEX_API_KEY: ambient, HEALER_PROXY_KEY: ambient });
  assert.equal(ready.verification.loaded, true);
  assert.equal(ready.status, "verified");
  assert.equal(ready.scope, "decision+tasks");
  assert.equal(existsSync(join(root, ".eval/rules/checker.md")), false);
  const applied = await report(["apply"]);
  assert.equal(readFileSync(join(root, applied.data.file), "utf8").trim(), rule);
  assert.equal(sent.length, 37);
  // The recorded miss is now fixed. No worker runs and the old approval is spent.
  const noFailure = JSON.parse((await run([...args, ...command], 1)).stdout);
  assert.equal(noFailure.data.status, "no-failure");
  assert.equal(noFailure.data.verification, undefined);
  assert.equal(noFailure.stats.calls, 1);
  assert.equal((await report(["heal", "status", "--recorded"])).data.status, "no-failure");
  await run(["apply"], 2);
  assert.equal(sent.length, 39);
});
