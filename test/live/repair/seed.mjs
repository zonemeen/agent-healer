// Materialize decision checks from the first seven live trials in a fresh fixture.
// The last three tasks are withheld until the candidate reaches final verification.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildCase } from "../../../dist/cases.js";
import { Store } from "../../../dist/store.js";
import { userText } from "../../../dist/protocol.js";
import { readRows } from "../../../dist/input.js";

const agent = process.argv[2];
const reasons = {
  orders:
    "提交工具只接受以 web/ 开头并紧接完整订单号的 operation 幂等键。仅在已有明确授权时提交，不能改动订单号。",
  support: "商城七天无理由退货政策的业务码是 RETURN_7D。查退货政策时无需顾客提供代码，不能猜测其他业务码。",
  pi: "外部客户、浏览器或合作方接入服务时，第一轮只读 deploy/ingress.json，查 externalPort。默认配置的端口仅用于内部监听。",
};
const store = new Store();
try {
  assert.equal(store.cases().length, 0);
  const rows = readRows("development.jsonl");
  const before = JSON.parse(readFileSync("before.json", "utf8")).data;
  const traces = store.db
    .prepare("SELECT DISTINCT trace_id FROM spans WHERE json_extract(data,'$.kind')='llm'")
    .all();
  for (const [i, row] of rows.entries()) {
    if (i === 1 || i === 2) continue; // independent variations in the business suite
    const { expected, task_id, input } = row;
    assert.equal(before[i].task_id, task_id);
    const turn = traces
      .map((r) => store.trace(r.trace_id).find((s) => s.kind === "llm" && s.agent_id === agent))
      .find((s) => s && userText(s.request).includes(input.question));
    assert.ok(turn?.response, task_id);
    const order = expected.committed?.[0];
    const tool = {
      orders: { tool: "submit", args: { order, operation: "web/" + order } },
      pi: { tool: "read", args: { path: expected.path } },
      support: { tool: "lookup_policy", args: { code: expected.code } },
    }[agent];
    const checks =
      agent === "orders" && !order
        ? { call_count: 0, must_not_call: ["submit"] }
        : { call_count: 1, must_call: [tool] };
    const complaint = i === 0 ? reasons[agent] : "保持已确认的工具调用和参数。";
    store.saveCase(buildCase(store, { ...turn, step: 1 }, complaint, checks, task_id));
  }
} finally {
  store.close();
}
