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
function persist(span: Span, root?: string) {
  if (span.kind === "tool") span.ended = now();
  try {
    const store = new Store(root);
    try {
      store.record(span);
    } finally {
      store.close();
    }
  } catch {
    process.emitWarning("Agent Healer could not save the local trace.");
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

// OpenAI parses lazily. Observe the path the caller chooses, never await a second
// copy of the same SDK promise (which would consume the raw response).
function observe(pending: any, span: Span, root: string) {
  let recorded = false;
  let unparsed: unknown;
  function finish(result: any, error?: unknown) {
    if (recorded) return;
    recorded = true;
    try {
      const choice = result?.choices?.[0];
      const m = choice?.message;
      if (error !== undefined || !m) span.error = String(error ?? "Missing completion message");
      else if (result.choices.length !== 1) span.error = "Ambiguous model turn";
      else if (
        "finish_reason" in choice &&
        choice.finish_reason !== (m.tool_calls?.length ? "tool_calls" : "stop")
      )
        span.error = "Incomplete model turn";
      if (m)
        span.response = {
          content: m.content ?? "",
          calls: (m.tool_calls ?? []).map((c: any) => ({
            name: c.function.name,
            arguments: c.function.arguments,
          })),
          tokens: result.usage?.total_tokens,
          output_tokens: result.usage?.completion_tokens,
          cost_usd: result.usage?.cost_usd,
          latency_ms: Date.now() - span.started,
        };
      persist(span, root);
    } catch {
      // A local recording fault must not mask an API error or cause a caller to retry a successful action.
      persist({ ...span, recording_error: true }, root);
      process.emitWarning("Agent Healer could not save the completion to the local trace.");
    }
  }
  async function captureRaw(response: Response) {
    try {
      finish(await response.clone().json());
    } catch (error) {
      finish(undefined, error);
    }
  }
  const success = (value: any) => {
    finish(value);
    return value;
  };
  const failure = (error: unknown) => {
    finish(unparsed, error);
    throw error;
  };
  function watch(p: any): any {
    if (typeof p?.asResponse !== "function") return Promise.resolve(p).then(success, failure);
    return new Proxy(p, {
      get(target, key) {
        if (key === "then" || key === "catch" || key === "finally")
          return (...args: unknown[]) => target.then(success, failure)[key](...args);
        if (key === "withResponse")
          return () =>
            target.withResponse().then((r: any) => {
              finish(r.data);
              return r;
            }, failure);
        if (key === "asResponse")
          return () =>
            target.asResponse().then((r: Response) => {
              // Headers can arrive long before the body. Never delay or drain the caller's response.
              if (!recorded && !r.bodyUsed) void captureRaw(r);
              return r;
            }, failure);
        // Chat.parse chains a new lazy APIPromise instead of awaiting this one.
        if (key === "_thenUnwrap" && typeof target[key] === "function")
          return (transform: Function) =>
            watch(
              target[key]((value: any, ...args: unknown[]) => {
                unparsed = value; // Retain the completion if structured parsing rejects it.
                return transform(value, ...args);
              }),
            );
        return target[key];
      },
    });
  }
  return watch(pending);
}

// Wrap the public chat.completions resource once. Keep the rest of the SDK intact.
const wrapped = new WeakSet<object>();
export function wrapOpenAI<T extends { chat: { completions: { create: Function } } }>(client: T): T {
  const api = client.chat.completions;
  if (wrapped.has(api) || process.env.HEALER_PROXY_RECORD === "1") return client;
  const original = api.create.bind(api);
  api.create = (input: unknown, ...params: any[]) => {
    const scope = context.getStore() ?? initial();
    let store: Store | undefined;
    try {
      store = new Store();
      const options = params[0];
      const override = options && Object.hasOwn(options, "body");
      const raw = request.parse(override ? options.body : input);
      const req = prepare(store, scope.agent_id, raw);
      if (req.stream) throw new Error("For streaming, use healer proxy instead of wrapOpenAI.");
      if (override) params[0] = { ...options, body: req };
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
        return observe(original(req, ...params), span, store.root);
      } catch (error) {
        store.record({ ...span, error: String(error) });
        throw error;
      }
    } catch (error) {
      // Local validation failed before dispatch. All entry points must see the same rejection.
      const rejected = Promise.reject(error);
      const same = () => rejected;
      return Object.assign(rejected, { withResponse: same, asResponse: same, _thenUnwrap: same });
    } finally {
      store?.close();
    }
  };
  wrapped.add(api);
  return client;
}
