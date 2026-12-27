import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { Store, yaml } from "./store.js";
import { binding, prepare, snapshots } from "./assets.js";
import { request, id, type Span } from "./protocol.js";

export type { Case, Request, Decision, Span } from "./protocol.js";
type Scope = { agent_id: string; trace_id: string; parent_span_id?: string };
const context = new AsyncLocalStorage<Scope>();
const now = () => performance.timeOrigin + performance.now();
const initial = () => ({
  agent_id: process.env.HEALER_AGENT_ID || "main",
  trace_id: process.env.HEALER_TRACE_ID || randomUUID(),
});
function persist(span: Span) {
  if (span.kind === "tool") span.ended = now();
  const store = new Store();
  try {
    store.saveSpan(span);
  } finally {
    store.close();
  }
}
function wrap(kind: "agent" | "tool", name: string) {
  return function <F extends (this: any, ...args: any[]) => any>(
    fn: F,
    _context?: ClassMethodDecoratorContext,
  ): F {
    return function (this: unknown, ...args: unknown[]) {
      const scope = context.getStore() ?? initial();
      const span: Span = {
        v: 1,
        kind,
        name,
        source: "ts",
        ...scope,
        span_id: randomUUID(),
        started: now(),
        input: args,
      };
      if (kind === "agent") span.agent_id = id.parse(name);
      const complete = (result: unknown) => {
        persist({ ...span, output: result });
        return result;
      };
      const failed = (err: unknown) => {
        persist({ ...span, error: String(err) });
        throw err;
      };
      return context.run(
        { agent_id: span.agent_id, trace_id: span.trace_id, parent_span_id: span.span_id },
        () => {
          let result;
          try {
            result = fn.apply(this, args);
          } catch (err) {
            return failed(err);
          }
          return result && typeof result.then === "function"
            ? result.then(complete, failed)
            : complete(result);
        },
      );
    } as F;
  };
}
export const evalAgent = (name: string) => wrap("agent", name);
export const evalTool = (name: string) => wrap("tool", name);
export function bindPrompt(agent: string, file: string): string {
  const store = new Store();
  try {
    const prior = store.config.prompts[id.parse(agent)];
    if (prior && prior !== file) throw new Error("Conflicting prompt file for " + agent);
    store.config.prompts[agent] = file;
    const value = binding(store, agent)!.value;
    if (!prior) store.write(".eval/config.yaml", yaml(store.config));
    return value;
  } finally {
    store.close();
  }
}

// Wrap the public chat.completions resource once. Keep the rest of the SDK intact.
const wrapped = new WeakSet<object>();
export function wrapOpenAI<T extends { chat: { completions: { create: Function } } }>(client: T): T {
  const api = client.chat.completions;
  if (wrapped.has(api) || process.env.HEALER_PROXY_RECORD === "1") return client;
  const original = api.create.bind(api);
  api.create = async (input: unknown, ...params: unknown[]) => {
    const scope = context.getStore() ?? initial();
    const store = new Store();
    try {
      const raw = request.parse(input);
      const req = prepare(store, scope.agent_id, raw);
      if (req.stream) throw new Error("For streaming, use healer proxy instead of wrapOpenAI.");
      const span: Span = {
        v: 1,
        kind: "llm",
        source: "ts",
        ...scope,
        span_id: randomUUID(),
        started: Date.now(),
        ...snapshots(raw, req),
      };
      try {
        const result = await original(req, ...params);
        const m = result.choices[0].message;
        span.response = {
          content: m.content ?? "",
          calls: (m.tool_calls ?? []).map((c: any) => c.function),
          tokens: result.usage?.total_tokens,
          latency_ms: Date.now() - span.started,
        };
        return result;
      } catch (err) {
        span.error = String(err);
        throw err;
      } finally {
        store.saveSpan(span);
      }
    } finally {
      store.close();
    }
  };
  wrapped.add(api);
  return client;
}
