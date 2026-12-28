import { createServer, type ServerResponse, type IncomingMessage } from "node:http";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { request, id, getText, type Decision, type Inference, type Request } from "./protocol.js";
import { Store } from "./store.js";
import { prepare, snapshots } from "./assets.js";
import { clean, slice } from "./privacy.js";
import { decide } from "./model.js";

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}
async function readBody(req: IncomingMessage) {
  const bytes = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 8 * 1024 * 1024) throw new Error("Chat request exceeds 8 MiB");
    bytes.push(chunk);
  }
  return request.parse(JSON.parse(Buffer.concat(bytes).toString("utf8")));
}
// Local readers may require absolute paths. Translate only the child reply,
// leaving the model's request and recorded decision unchanged.
function localReads(store: Store, input: Request, decision: Decision): Decision {
  if (
    !decision.calls.length ||
    !input.messages.some((m) => {
      if (!["system", "developer", "user"].includes(m.role)) return false;
      const text = getText(m.content);
      const index = text.indexOf(store.root);
      return index >= 0 && /^(?:$|[\s/"'])/.test(text.slice(index + store.root.length));
    })
  )
    return decision;
  const calls = decision.calls.map((call) => {
    if (!["read", "read_file", "read_text_file"].includes(call.name)) return call;
    const tool = input.tools?.find((t) => t.function.name === call.name);
    const properties = tool?.function.parameters?.properties;
    if (!properties || typeof properties !== "object") return call;
    try {
      const args = JSON.parse(call.arguments);
      const key = Object.entries(properties).find(
        ([k, schema]) =>
          (k === "file_path" || k === "path") && schema?.type === "string" && typeof args?.[k] === "string",
      )?.[0];
      const prefix = "<WORKSPACE>/";
      if (!key || !args[key].startsWith(prefix)) return call;
      const file = args[key].slice(prefix.length);
      if (/(?:^|[\\/])(?:(?:\.\.|\.git|\.eval)(?:[\\/]|$)|\.env)/i.test(file)) return call;
      args[key] = store.path(file);
      return { ...call, arguments: JSON.stringify(args) };
    } catch {
      return call;
    }
  });
  return { ...decision, calls };
}
function respond(res: ServerResponse, d: Decision, stream: boolean, model: string) {
  const meta = { id: "chatcmpl-" + randomUUID(), created: Math.floor(Date.now() / 1000), model };
  const calls = d.calls.map((c) => ({
    id: "call_" + randomUUID().replaceAll("-", "").slice(0, 20),
    type: "function",
    function: c,
  }));
  const msg = {
    role: "assistant",
    content: d.content || null,
    ...(calls.length ? { tool_calls: calls } : {}),
  };
  const finish_reason = calls.length ? "tool_calls" : "stop";
  const usage =
    d.tokens == null || d.output_tokens == null
      ? undefined
      : {
          prompt_tokens: d.tokens - d.output_tokens,
          completion_tokens: d.output_tokens,
          total_tokens: d.tokens,
          cost_usd: d.cost_usd,
        };
  if (!stream)
    return send(res, 200, {
      ...meta,
      object: "chat.completion",
      choices: [{ index: 0, message: msg, finish_reason }],
      usage,
    });
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const chunk = (choices: unknown[], extra = {}) =>
    res.write(
      "data: " + JSON.stringify({ ...meta, object: "chat.completion.chunk", choices, ...extra }) + "\n\n",
    );
  chunk([{ index: 0, delta: { role: "assistant" }, finish_reason: null }]);
  if (d.content) chunk([{ index: 0, delta: { content: d.content }, finish_reason: null }]);
  for (const [index, call] of calls.entries())
    chunk([{ index: 0, delta: { tool_calls: [{ index, ...call }] }, finish_reason: null }]);
  chunk([{ index: 0, delta: {}, finish_reason }]);
  if (usage) chunk([], { usage });
  res.end("data: [DONE]\n\n");
}
export async function listen(
  store: Store,
  model: Inference,
  options: {
    agent: string;
    record: boolean;
    port: number;
    key?: string;
    singleTask?: boolean;
    onTurn?: (input: Request, result?: Decision) => void;
  },
) {
  const key = options.key || randomUUID();
  const trace_id = randomUUID(),
    agent_id = id.parse(options.agent);
  let parent_span_id: string | undefined;
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== "Bearer " + key)
      return send(res, 401, { error: { message: "Invalid local token" } });
    const url = req.url?.split("?")[0];
    if (url === "/v1/models")
      return send(res, 200, {
        object: "list",
        data: [
          { id: model.modelName ?? store.config.model, object: "model", owned_by: model.backend ?? "codex" },
        ],
      });
    if (req.method !== "POST" || url !== "/v1/chat/completions")
      return send(res, 404, { error: { message: "Use /v1/chat/completions" } });
    try {
      const input = await readBody(req);
      const explicit = req.headers["x-healer-trace-id"];
      const current =
        explicit !== undefined ? id.parse(explicit) : options.singleTask ? trace_id : randomUUID();
      if (current === "last") throw new Error("Reserved trace id");
      const parent = req.headers["x-healer-parent-span-id"];
      const previous =
        parent !== undefined
          ? id.parse(parent)
          : !explicit && options.singleTask
            ? parent_span_id
            : undefined;
      if (parent !== undefined && store.span(previous!)?.trace_id !== current)
        throw new Error("Parent span belongs to a different task or is unknown");
      const body = slice(options.record ? prepare(store, agent_id, input) : input, store.root, true);
      if (model.backend === "openai") body.model = model.modelName;
      const started = Date.now();
      let result: Decision | undefined;
      try {
        result = await decide(model, body);
      } finally {
        options.onTurn?.(input, result);
        if (options.record) {
          const span_id = randomUUID();
          const recorded = store.record({
            v: 1,
            kind: "llm",
            trace_id: current,
            span_id,
            parent_span_id: previous,
            agent_id,
            source: "proxy",
            started,
            ...snapshots(input, body),
            ...(result ? { response: result } : { error: "Model turn failed" }),
          });
          if (recorded) {
            res.setHeader("X-Healer-Trace-Id", current);
            res.setHeader("X-Healer-Span-Id", span_id);
            if (!explicit && options.singleTask) parent_span_id = span_id;
          }
        }
      }
      const reply = options.singleTask ? localReads(store, input, result) : result;
      respond(res, reply, input.stream === true, model.modelName ?? store.config.model);
    } catch (e) {
      send(res, 400, { error: { message: clean((e as Error).message, store.root), type: "healer_error" } });
    }
  });
  server.listen(options.port, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Local server failed to bind");
  const url = "http://127.0.0.1:" + address.port + "/v1";
  const env = {
    OPENAI_BASE_URL: url,
    OPENAI_API_KEY: key,
    HEALER_MODEL: model.modelName ?? store.config.model,
    HEALER_TRACE_ID: trace_id,
    HEALER_ROOT: store.root,
    HEALER_AGENT_ID: agent_id,
    HEALER_PROXY_RECORD: options.record ? "1" : "0",
  };
  return {
    url,
    key,
    trace_id,
    env,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
export async function proxy(
  store: Store,
  model: Inference,
  command: string[],
  agent: string,
  port = 0,
  record = true,
) {
  const local = await listen(store, model, {
    agent,
    record,
    port,
    singleTask: command.length > 0,
    key: process.env.HEALER_PROXY_KEY,
  });
  const env: NodeJS.ProcessEnv = { ...process.env, ...local.env };
  delete env.HEALER_OPENAI_API_KEY;
  try {
    if (!command.length) {
      console.error(
        "OPENAI_BASE_URL=" + local.url + "\nOPENAI_API_KEY=" + local.key + "\nPress Ctrl+C to stop.",
      );
      await new Promise<void>((resolve) => {
        process.once("SIGINT", () => resolve());
        process.once("SIGTERM", () => resolve());
      });
      return 0;
    }
    const child = spawn(command[0], command.slice(1), { env, stdio: "inherit" });
    const stop = () => child.kill("SIGTERM");
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    try {
      const [code] = await once(child, "exit");
      return code ?? 1;
    } finally {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    }
  } finally {
    await local.close();
  }
}
