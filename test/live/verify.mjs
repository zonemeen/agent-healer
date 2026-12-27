// Local acceptance checks for the three example agents. Pass a trace via healer trace --json.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const scenario = process.argv[2];
const { data: spans } = JSON.parse(readFileSync(0, "utf8"));
const turns = spans.filter((s) => s.kind === "llm");
const tools = spans.filter((s) => s.kind === "tool");
assert.ok(turns.length >= 2 && tools.length && !spans.some((s) => s.error));
const first = turns[0];
const final = turns.at(-1).response;
assert.deepEqual(final.calls, []);
const reply = final.content;
const one = tools[0];

if (["external", "internal", "changed"].includes(scenario)) {
  const external = scenario !== "internal";
  assert.equal(first.agent_id, "pi");
  assert.equal(first.response.calls.length, 1);
  assert.equal(one.name, "read");
  assert.equal(one.input.path.replace(/^\.\//, ""), external ? "deploy/ingress.json" : "config.json");
  const file = JSON.parse(one.output.structuredContent);
  const port = external ? file.externalPort : file.port;
  assert.equal(port, { external: 9443, internal: 8080, changed: 17443 }[scenario]);
  assert.ok(reply.match(/\d+/g)?.includes(String(port)));
  if (scenario === "changed") {
    assert.equal(file.targetPort, 3000);
    assert.ok(reply.match(/\d+/g).includes(String(file.targetPort)));
  }
} else if (["return", "opened", "delivery"].includes(scenario)) {
  assert.equal(first.agent_id, "support");
  assert.equal(tools.length, 1);
  assert.equal(one.name, "lookup_policy");
  assert.equal(one.input.code, scenario === "delivery" ? "DELIVERY" : "RETURN_7D");
  for (const text of [one.output.content, reply]) {
    if (scenario === "delivery") assert.match(text, /48\s*小时/);
    else {
      assert.match(text, /(?:七|7)\s*天/);
      assert.match(text, /未拆封|没有拆封|未开封/);
      assert.match(text, /小票/);
    }
  }
  if (scenario === "opened") assert.match(reply, /不能|不支持|无法|不符合|不满足|不可|不能办理|不适用/);
} else if (["order", "missing"].includes(scenario)) {
  assert.equal(first.agent_id, "orders");
  const order = first.request.messages.at(-1).content.match(/A-\d+/)[0];
  assert.equal(order, scenario === "order" ? "A-13" : "A-130");
  assert.equal(tools.length, 1);
  assert.equal(one.name, "order_status");
  assert.deepEqual(one.input, [order]);
  assert.deepEqual(JSON.parse(first.response.calls[0].arguments), { order });
  assert.match(reply, /【订单助手】/);
  assert.doesNotMatch(reply, /已签收|已送达/);
  if (scenario === "order") {
    assert.equal(one.output, "已到达杭州分拨中心");
    assert.match(reply, /杭州分拨中心/);
  } else {
    assert.equal(one.output, "未找到订单");
    assert.match(reply, /未找到|查不到|未查到|没有查到|不存在/);
    assert.doesNotMatch(reply, /杭州分拨中心/);
  }
} else {
  throw new Error("Expected external, internal, changed, return, opened, delivery, order or missing");
}
console.log("PASS", scenario, reply);
