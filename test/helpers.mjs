import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Store } from "../dist/store.js";
import { decisionSchema } from "../dist/protocol.js";
import { prescription } from "../dist/assets.js";

export function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), "healer-test-"));
  const store = new Store(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return store;
}
export const tool = (name = "read", key = "path") => ({
  type: "function",
  function: {
    name,
    description: "Use " + name,
    parameters: {
      type: "object",
      required: [key],
      properties: { [key]: { type: "string" } },
      additionalProperties: false,
    },
  },
});
export const request = (text = "What is the current version?", tools = [tool(), tool("edit")]) => ({
  model: "gpt-6.2-sol",
  messages: [
    { role: "system", content: "Be accurate." },
    { role: "user", content: text },
  ],
  tools,
});
export const answer = (content = "ok", calls = []) => ({ content, calls });
export const call = (name = "read", value = "VERSION", key = "path") => ({
  name,
  arguments: JSON.stringify({ [key]: value }),
});
export function record(store, req = request(), response = answer(), fields = {}) {
  const span = {
    v: 1,
    kind: "llm",
    source: "fixture",
    span_id: randomUUID(),
    trace_id: randomUUID(),
    agent_id: "main",
    request: req,
    response,
    started: Date.now(),
    ...fields,
  };
  store.saveSpan(span);
  return span;
}
export const fixture = (checks, req = request()) => ({
  version: 1,
  id: "example",
  agent_id: "main",
  complaint: "check decision",
  source: { trace_id: "t", span_id: "s", step: 1 },
  request: req,
  checks,
  tier: "smoke",
  cluster: "test",
});
export const plan = (route = "prompt", fields = {}) => ({
  route,
  rule: "Always check VERSION for version questions.",
  reason: "Missing instruction",
  tool: "",
  trigger: "",
  ...fields,
});
export function fake(routes = {}) {
  return {
    count: 0,
    async query(instructions, data, schema) {
      this.count++;
      const key =
        schema === decisionSchema
          ? "decision"
          : schema === prescription
            ? "doctor"
            : data.questions
              ? "judge"
              : "compile";
      if (!routes[key]) throw new Error("Unexpected model call: " + key);
      return { value: schema.parse(await routes[key](data)), tokens: 16, output_tokens: 4, latency_ms: 10 };
    },
  };
}
