import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Store } from "./store.js";
import { request, type Span } from "./protocol.js";
import { prepare, snapshots } from "./assets.js";
const now = () => performance.timeOrigin + performance.now();

// Only depend on the public extension hooks, not a particular package name or Pi installation.
interface Pi {
  on(name: string, handler: (event: any, ctx: { cwd: string }) => unknown): unknown;
}
export default function extension(pi: Pi) {
  const agent_id = process.env.HEALER_AGENT_ID || "pi";
  let store: Store | undefined;
  let trace_id: string, commit: string | undefined, previous: string | undefined, pending: Span | undefined;
  const tools = new Map<string, Span>();
  const start = (cwd: string) => {
    store?.close();
    store = new Store(process.env.HEALER_ROOT || cwd);
    trace_id = process.env.HEALER_TRACE_ID || randomUUID();
    previous = undefined;
    pending = undefined;
    tools.clear();
    try {
      commit = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd,
        stdio: ["ignore", "pipe", "ignore"],
        encoding: "utf8",
      }).trim();
    } catch {
      commit = undefined;
    }
  };
  const newSpan = (kind: Span["kind"]): Span => ({
    v: 1,
    kind,
    source: "pi",
    agent_id,
    trace_id,
    span_id: randomUUID(),
    parent_span_id: previous,
    started: kind === "tool" ? now() : Date.now(),
    commit,
  });
  pi.on("agent_start", (_, ctx) => start(ctx.cwd));
  pi.on("before_provider_request", (event, ctx) => {
    if (!store) start(ctx.cwd);
    if (process.env.HEALER_PROXY_RECORD === "1") return;
    const parsed = request.safeParse(event.payload);
    if (!parsed.success) throw new Error("Healer Pi extension requires an openai-completions provider.");
    const effective = prepare(store!, agent_id, parsed.data);
    pending = { ...newSpan("llm"), ...snapshots(parsed.data, effective) };
    return effective;
  });
  pi.on("message_end", ({ message }) => {
    if (!pending || message.role !== "assistant") return;
    if (["error", "aborted", "length"].includes(message.stopReason)) {
      pending.error = message.errorMessage || message.stopReason;
    } else {
      const content: string[] = [],
        calls = [];
      for (const part of message.content) {
        if (part.type === "text") content.push(part.text);
        if (part.type === "toolCall")
          calls.push({ name: part.name, arguments: JSON.stringify(part.arguments) });
      }
      pending.response = {
        content: content.join(""),
        calls,
        tokens: message.usage?.totalTokens,
        output_tokens: message.usage?.output,
        latency_ms: Date.now() - pending.started,
      };
    }
    store!.record(pending);
    previous = pending.span_id;
    pending = undefined;
  });
  pi.on("tool_execution_start", (event) => {
    const span = { ...newSpan("tool"), name: event.toolName, input: event.args };
    span.parent_span_id = tools.get(event.parentToolCallId)?.span_id ?? previous;
    tools.set(event.toolCallId, span);
  });
  pi.on("tool_execution_end", (event) => {
    const span = tools.get(event.toolCallId);
    if (span)
      store!.record({
        ...span,
        ended: now(),
        output: event.result,
        error: event.isError ? "tool failed" : undefined,
      });
    tools.delete(event.toolCallId);
  });
  pi.on("session_shutdown", () => {
    store?.close();
    store = undefined;
  });
}
