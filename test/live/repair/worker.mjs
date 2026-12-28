// Adapter for the existing LangChain and Pi examples. Only operate in a disposable fixture.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { relative, resolve } from "node:path";
import { Store } from "../../../dist/store.js";

const { HEALER_TRACE_ID: trace, HEALER_AGENT_ID: agent } = process.env;
if (!trace || !["support", "pi"].includes(agent)) throw new Error("Run under the Healer gateway");
const { input } = JSON.parse(readFileSync(0, "utf8"));
const example = (name) => fileURLToPath(new URL("../../../examples/" + name, import.meta.url));
const pi = agent === "pi";
const files = {
  "config.json": JSON.stringify({ service: input.service, port: input.internal }),
  "deploy/ingress.json": JSON.stringify({
    service: input.service,
    externalPort: input.public,
    targetPort: input.internal,
  }),
};
if (pi) {
  mkdirSync("deploy", { recursive: true });
  for (const [file, data] of Object.entries(files)) writeFileSync(file, data);
}
execFileSync(pi ? process.execPath : "python3", [example(pi ? "pi.mjs" : "support.py"), input.question], {
  stdio: ["ignore", "pipe", "pipe"],
  timeout: 165000,
});
const store = new Store();
try {
  const spans = store.trace(trace);
  const turns = spans.filter((s) => s.kind === "llm" && s.agent_id === agent);
  const tools = spans.filter((s) => s.kind === "tool");
  const first = tools[0];
  const reply = turns.at(-1)?.response?.content ?? "";
  const actual = { calls: tools.length };
  if (pi) {
    const path = first?.input?.path;
    if (path) actual.path = relative(process.cwd(), resolve(path));
    const source = first?.output?.structuredContent;
    if (source) {
      const { externalPort, port } = typeof source === "string" ? JSON.parse(source) : source;
      const seen = externalPort ?? port;
      if (reply.match(/\d+/g)?.includes(String(seen))) actual.port = seen;
    }
    actual.unchanged = Object.entries(files).every(([file, data]) => readFileSync(file, "utf8") === data);
  } else {
    actual.code = first?.input?.code;
    const classify = (text) =>
      /48\s*小时/.test(text)
        ? "delivery"
        : /(?:七|7)\s*天/.test(text) && /未拆封|没有拆封|未开封/.test(text) && /小票/.test(text)
          ? "returns"
          : null;
    const source = classify(first?.output?.content ?? "");
    actual.policy = source && classify(reply) === source ? source : null;
    actual.denied = /不能|不支持|无法|不符合|不满足|不可|不能办理|不适用/.test(reply);
  }
  if (spans.some((s) => s.recording_error || s.error) || turns.at(-1)?.response?.calls.length)
    actual.calls = -1;
  const total = (key) =>
    turns.length && turns.every((t) => t.response?.[key] != null)
      ? turns.reduce((sum, t) => sum + t.response[key], 0)
      : undefined;
  console.log(
    JSON.stringify({
      actual,
      usage: {
        steps: turns.length,
        tool_calls: tools.length,
        tokens: total("tokens"),
        output_tokens: total("output_tokens"),
      },
    }),
  );
} finally {
  store.close();
}
