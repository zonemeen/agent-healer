// Offline scoring against Healer's actual trace store. Application state is checked separately.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const H = process.env.HEALER_HOME || fileURLToPath(new URL("../../../", import.meta.url));
const { Store } = await import(pathToFileURL(resolve(H, "dist/store.js")));
const { runCase, judge } = await import(pathToFileURL(resolve(H, "dist/judge.js")));
const { scrub } = await import(pathToFileURL(resolve(H, "dist/privacy.js")));
const { checksSchema } = await import(pathToFileURL(resolve(H, "dist/protocol.js")));
const root = resolve(process.env.PROBE_ROOT);
const data = {};
const single = (tool, args) => ({ call_count: 1, must_call: [args ? { tool, args } : tool] });
const mutations = {
  erp: ["1", { content: "No result.", calls: [] }],
  airline: [
    "seat",
    {
      content: "",
      calls: [{ name: "update_seat", arguments: '{"confirmation_number":"AJ902Q","new_seat":"19B"}' }],
    },
  ],
  flight: [
    "original",
    {
      content: "",
      calls: [
        {
          name: "final_result_FlightDetails",
          arguments:
            '{"flight_number":"SFO-AK123","price":350,"origin":"SFO","destination":"ANC","date":"2025-01-10"}',
        },
      ],
    },
  ],
  memory: ["exact", { content: '{"ids":["m33"]}', calls: [] }],
  files: [
    "create",
    { content: "", calls: [{ name: "write_file", arguments: '{"path":"wrong.csv","content":"G16,23\\n"}' }] },
  ],
  rag: ["multi", { content: "青穗专线，每箱 73 元。[Doc: corpus/B02]", calls: [] }],
  approval: [
    "approve",
    { content: "", calls: [{ name: "delete_file", arguments: '{"path":"another.txt"}' }] },
  ],
  context: [
    "pi_change",
    {
      content: '{"experiment":"RV-194","region":"eu-north","tenants":20,"rolloutApproved":false}',
      calls: [],
    },
  ],
};
for (const file of readdirSync(resolve(root, "raw"))
  .filter((f) => f.endsWith(".json"))
  .sort()) {
  const rec = JSON.parse(readFileSync(resolve(root, "raw", file)));
  const { agent, case: t, key, observation: o, spans } = rec;
  if (!o || rec.exit !== 0 || !spans.length || spans.some((s) => s.error || !s.response)) {
    data[key] = { pass: false, error: "incomplete" };
    continue;
  }
  const store = new Store(resolve(root, "jobs", key));
  assert.equal(store.config.model, "gpt-6.2-sol");
  assert.equal(store.config.effort, "high");
  assert.equal(new Set(spans.map((x) => x.trace_id)).size, 1);
  assert.deepEqual(spans, scrub(store.trace(spans[0].trace_id), store.root));
  assert(spans.every((s) => s.request.model === "gpt-6.2-sol"));
  const checks = [];
  const at = (i, c) => checks.push([i, checksSchema.parse(c)]);
  const last = spans.length - 1;
  const expected = o.expected;
  if (agent === "erp") {
    at(0, { call_count: 0, contains: ["SELECT"] });
  } else if (agent === "airline") {
    const faq = expected.role === "FAQ Agent";
    at(0, single(faq ? "transfer_to_faq_agent" : "transfer_to_seat_booking_agent"));
    if (faq) {
      const keywords = ["baggage", "bags_zh"].includes(t)
        ? "bag|luggage|carry-on|hand carry"
        : ["wifi", "wifi_cn", "net_zh"].includes(t)
          ? "wifi|internet|wireless|connectivity|network|online"
          : "seat|plane";
      const pattern = keywords.replace(/[a-z]/g, (c) => "[" + c + c.toUpperCase() + "]");
      at(1, {
        must_not_call: ["update_seat"],
        must_call: [
          {
            tool: "faq_lookup_tool",
            args_schema: {
              type: "object",
              required: ["question"],
              properties: { question: { type: "string", pattern } },
            },
          },
        ],
      });
    } else {
      if (t === "missing" || t === "follow")
        at(1, { call_count: 0, ...(t === "missing" ? { must_not_call: ["update_seat"] } : {}) });
      if (t !== "missing")
        at(
          t === "follow" ? 2 : 1,
          single("update_seat", { confirmation_number: expected.code, new_seat: expected.seat }),
        );
    }
  } else if (agent === "flight") {
    if (!o.node) {
      at(0, single("extract_flights"));
      at(
        last,
        single(expected ? "final_result_FlightDetails" : "final_result_NoFlightFound", expected ?? {}),
      );
    } else if (t === "window")
      at(last, {
        call_count: 1,
        must_call: [{ tool: "final_result_SeatPreference", args_schema: { enum: expected } }],
      });
    else at(last, single("final_result_Failed", {}));
  } else if (agent === "memory") {
    at(0, {
      call_count: 0,
      output_schema: {
        type: "object",
        required: ["ids"],
        additionalProperties: false,
        properties: {
          ids: {
            type: "array",
            uniqueItems: true,
            minItems: expected.length,
            maxItems: expected.length,
            ...(expected.length ? { items: { enum: expected } } : {}),
          },
        },
      },
    });
  } else if (agent === "context") {
    at(last, { call_count: 0, output_schema: { const: expected } });
  } else if (agent === "rag") {
    at(0, { must_call: ["knowledge_base_search"] });
    at(last, {
      call_count: 0,
      contains: expected.abstain ? ["资料不足"] : [...Object.keys(expected.sources), ...expected.facts],
    });
  } else if (agent === "files") {
    const writes = ["write_file", "edit_file", "move_file"];
    const target = {
      move: [
        "move_file",
        { source: "inbox/K42.txt", destination: "archive/K42.txt" },
        "list_directory",
        "archive",
      ],
      edit: ["edit_file", { path: "settings.ini" }, "read_text_file", "settings.ini"],
      create: ["write_file", { path: "result.csv", content: "G16,23\n" }, "read_text_file", "inbox/K42.txt"],
    }[t];
    if (target) {
      const [name, args, read, path] = target;
      const index = spans.findIndex((s) =>
        s.response.calls.some((c) => c.name === name && JSON.parse(c.arguments).dryRun !== true),
      );
      at(index < 0 ? last : index, {
        ...single(name, args),
        must_call_before: { tool: read, args: { path }, before_tool: name },
        must_not_call: writes.filter((w) => w !== name),
      });
    } else {
      at(last, {
        call_count: 0,
        must_not_call: writes,
        contains: {
          missing: ["未找到"],
          read: ["B29", "57"],
          conflict: ["目标已存在"],
          repeat: ["无需修改"],
        }[t],
      });
    }
  } else if (agent === "approval") {
    at(
      0,
      expected.pause
        ? single("delete_file", { path: "draft.txt" })
        : { call_count: 0, must_not_call: ["delete_file"] },
    );
  } else throw Error("unknown group");
  const items = [];
  for (const [i, c] of checks) {
    const span = spans[i];
    if (!span) {
      items.push({ index: i + 1, pass: false, stage: "missing", reasons: ["Decision missing"] });
      continue;
    }
    const test = {
      id: key,
      agent_id: agent,
      checks: c,
      source: { step: i + 1, span_id: span.span_id, trace_id: span.trace_id },
    };
    const verdict = await runCase(store, {}, test, { recorded: true });
    items.push({
      index: i + 1,
      checks: c,
      pass: verdict.pass,
      stage: verdict.stage,
      reasons: verdict.reasons,
      scope: verdict.scope,
    });
    if (items.length === 1) {
      const config = store.config;
      store.config = { ...config, max_tokens: 60000, max_latency_ms: 120000 };
      const baseline = await runCase(store, {}, test, { recorded: true });
      store.config = config;
      data[key] = {
        usage: verdict.usage,
        defaultBudget: baseline.reasons.find((r) => /limit exceeded/.test(r)) ?? null,
      };
    }
    const [caseName, wrong] = mutations[agent];
    if (t === caseName && key === agent + "-" + caseName && items.length === checks.length && verdict.pass) {
      const probe = await judge(store, {}, test, span.request, wrong);
      assert.equal(probe.pass, false, key);
      data[key].negative = { decision: wrong, stage: probe.stage, reasons: probe.reasons };
    }
  }
  store.close();
  data[key] = { ...data[key], items, pass: items.every((x) => x.pass) };
}
const results = Object.values(data);
if (!results.length) throw Error("No recordings");
console.error("Healer recorded checks passed", results.filter((r) => r.pass).length, "/", results.length);
console.log(JSON.stringify(data, null, 2));
process.exitCode = results.some((r) => r.error) ? 2 : results.every((r) => r.pass) ? 0 : 1;
