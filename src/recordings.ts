import { z } from "zod";
import { record, type Request, type Decision } from "./protocol.js";

// Convert completed text/function exchanges for offline grading. No credentials,
// server state, stream reconstruction or provider-specific replay.
const name = z.string().min(1);
const text = z.object({ type: z.literal("text"), text: z.string() });
const content = (block: z.ZodType<{ text: string }>) =>
  z.union([z.string(), z.array(block).transform((items) => items.map((item) => item.text).join(""))]);
const usage = z
  .object({
    input_tokens: z.int().nonnegative(),
    output_tokens: z.int().nonnegative(),
    cache_creation_input_tokens: z.int().nonnegative().nullish(),
    cache_read_input_tokens: z.int().nonnegative().nullish(),
    cost_usd: z.number().nonnegative().nullish(),
  })
  .nullish();
const base = { model: name, temperature: z.number().nullish(), top_p: z.number().nullish() };
const result = (parts: string[], calls: Decision["calls"], u: z.infer<typeof usage>) => ({
  content: parts.join(""),
  calls,
  ...(u && {
    tokens:
      u.input_tokens +
      u.output_tokens +
      (u.cache_creation_input_tokens ?? 0) +
      (u.cache_read_input_tokens ?? 0),
    output_tokens: u.output_tokens,
    cost_usd: u.cost_usd ?? undefined,
  }),
});
const forced = (name: string) => ({ type: "function", function: { name } });
const outputText = content(
  z.union([
    text.extend({ type: z.literal("output_text") }),
    z
      .object({ type: z.literal("refusal"), refusal: z.string() })
      .transform(({ refusal }) => ({ text: refusal })),
  ]),
);
const inputText = content(text.extend({ type: z.literal("input_text") }));
const completed = z.literal("completed").nullish();
const turn = () => ({
  role: "assistant",
  content: "",
  tool_calls: [] as { id: string; type: "function"; function: Decision["calls"][number] }[],
});
const fn = z.object({
  type: z.literal("function"),
  name,
  parameters: record.nullish(),
  strict: z.boolean().nullish(),
  description: z.string().nullish(),
});
const call = z.object({
  type: z.literal("function_call"),
  call_id: name,
  name,
  arguments: z.string(),
  status: completed,
});
const message = z.object({
  type: z.literal("message").optional(),
  role: z.enum(["user", "developer", "system"]),
  content: inputText,
});
const assistant = z.object({
  type: z.literal("message").optional(),
  role: z.literal("assistant"),
  content: outputText,
  status: completed,
});
const reasoning = z.object({ type: z.literal("reasoning"), status: completed });
const output = z.union([assistant, call, reasoning]);
const choice = z.enum(["none", "auto", "required"]);
const responses = z.object({
  protocol: z.literal("responses"),
  request: z.looseObject({
    ...base,
    instructions: z.string().nullish(),
    tools: z.array(fn).nullish(),
    input: z.union([
      z.string(),
      z.array(
        z.union([
          message,
          output,
          assistant.extend({ content: inputText }),
          z.object({
            type: z.literal("function_call_output"),
            call_id: name,
            output: inputText,
            status: completed,
          }),
          z.object({ type: z.literal("additional_tools"), tools: z.array(fn) }),
        ]),
      ),
    ]),
    previous_response_id: z.null().optional(),
    conversation: z.null().optional(),
    reasoning: z.looseObject({ effort: z.string().nullish() }).nullish(),
    tool_choice: z.union([choice, z.object({ type: z.literal("function"), name })]).nullish(),
    parallel_tool_calls: z.boolean().nullish(),
    max_output_tokens: z.number().nullish(),
    text: z.looseObject({ format: record.optional() }).nullish(),
  }),
  response: z.object({
    status: z.literal("completed"),
    error: z.null().optional(),
    output: z.array(output),
    usage,
  }),
});
function fromResponses({ request: r, response: s }: z.infer<typeof responses>) {
  const messages: Request["messages"] = [];
  const { input, tools: declared, instructions, ...settings } = r;
  if (instructions) messages.push({ role: "developer", content: instructions });
  const tools = declared ?? [];
  // Responses flattens one turn into several parts, including parallel calls.
  let current: ReturnType<typeof turn> | undefined;
  if (typeof input === "string") messages.push({ role: "user", content: input });
  else
    for (const item of input) {
      if (item.type === "reasoning") continue;
      if (item.type === "additional_tools") {
        tools.push(...item.tools);
        continue;
      }
      if (item.type === "function_call" || ("role" in item && item.role === "assistant")) {
        if (!current) messages.push((current = turn()));
        if (item.type === "function_call")
          current.tool_calls.push({
            id: item.call_id,
            type: "function",
            function: { name: item.name, arguments: item.arguments },
          });
        else current.content += item.content;
        continue;
      }
      current = undefined;
      if (item.type === "function_call_output")
        messages.push({ role: "tool", tool_call_id: item.call_id, content: item.output });
      else messages.push({ role: item.role, content: item.content });
    }
  const parts: string[] = [],
    calls: Decision["calls"] = [];
  for (const item of s.output) {
    if (item.type === "function_call") calls.push({ name: item.name, arguments: item.arguments });
    else if (item.type !== "reasoning") parts.push(item.content);
  }
  return {
    request: {
      ...settings,
      messages,
      reasoning_effort: r.reasoning?.effort,
      max_tokens: r.max_output_tokens,
      response_format: r.text?.format,
      tools: tools.map(({ type, parameters, ...f }) => ({
        type,
        function: { ...f, parameters: parameters ?? undefined },
      })),
      tool_choice:
        r.tool_choice && typeof r.tool_choice === "object" ? forced(r.tool_choice.name) : r.tool_choice,
    },
    response: result(parts, calls, s.usage),
  };
}

const toolUse = z.object({ type: z.literal("tool_use"), id: name, name, input: record });
const toolResult = z.object({
  type: z.literal("tool_result"),
  tool_use_id: name,
  content: content(text).optional(),
  is_error: z.boolean().optional(),
});
const anthropic = z.object({
  protocol: z.literal("anthropic"),
  request: z.looseObject({
    ...base,
    system: content(text).optional(),
    max_tokens: z.number().optional(),
    stop_sequences: z.array(z.string()).optional(),
    top_k: z.number().optional(),
    messages: z
      .array(
        z.object({
          role: z.enum(["user", "assistant"]),
          content: z.union([z.string(), z.array(z.union([text, toolUse, toolResult]))]),
        }),
      )
      .min(1),
    tools: z
      .array(
        z.object({
          name,
          input_schema: record,
          strict: z.boolean().optional(),
          description: z.string().optional(),
          type: z.literal("custom").optional(),
        }),
      )
      .optional(),
    tool_choice: z
      .object({
        type: z.enum(["auto", "any", "none", "tool"]),
        name: name.optional(),
        disable_parallel_tool_use: z.boolean().optional(),
      })
      .optional(),
  }),
  response: z.object({
    role: z.literal("assistant"),
    stop_reason: z.enum(["end_turn", "tool_use", "stop_sequence"]),
    content: z.array(z.union([text, toolUse])),
    usage,
  }),
});
function fromAnthropic({ request: r, response: s }: z.infer<typeof anthropic>) {
  const messages: Request["messages"] = [];
  const { system, messages: raw, tools, ...settings } = r;
  if (system) messages.push({ role: "system", content: system });
  const args = ({ name, input }: z.infer<typeof toolUse>) => ({ name, arguments: JSON.stringify(input) });
  for (const { role, content } of raw) {
    if (typeof content === "string") messages.push({ role, content });
    else if (role === "assistant") {
      const current = turn();
      for (const block of content) {
        if (block.type === "tool_result") throw new Error("Unexpected tool result from assistant");
        if (block.type === "text") current.content += block.text;
        else current.tool_calls.push({ id: block.id, type: "function", function: args(block) });
      }
      messages.push(current);
    } else
      for (const block of content) {
        if (block.type === "tool_use") throw new Error("Unexpected tool use from user");
        if (block.type === "text") messages.push({ role, content: block.text });
        else
          messages.push({
            role: "tool",
            tool_call_id: block.tool_use_id,
            content:
              block.is_error === undefined
                ? block.content
                : JSON.stringify({ isError: block.is_error, content: block.content }),
          });
      }
  }
  const choice = r.tool_choice;
  const calls = s.content.filter((b) => b.type === "tool_use").map(args);
  if ((s.stop_reason === "tool_use") !== !!calls.length) throw new Error("Inconsistent tool stop reason");
  return {
    request: {
      ...settings,
      messages,
      stop: r.stop_sequences,
      tools: tools?.map(({ name, description, input_schema, strict }) => ({
        type: "function",
        function: { name, description, parameters: input_schema, strict },
      })),
      tool_choice:
        choice?.type === "tool"
          ? forced(name.parse(choice.name))
          : choice?.type === "any"
            ? "required"
            : choice?.type,
      parallel_tool_calls:
        choice?.disable_parallel_tool_use === undefined ? undefined : !choice.disable_parallel_tool_use,
    },
    response: result(
      s.content.filter((b) => b.type === "text").map((b) => b.text),
      calls,
      s.usage,
    ),
  };
}

const provider = z.discriminatedUnion("protocol", [responses, anthropic]);
export function normalizeRecording(row: unknown) {
  if (!row || typeof row !== "object" || !("protocol" in row)) return row;
  const source = provider.parse(row);
  return { ...row, ...(source.protocol === "responses" ? fromResponses(source) : fromAnthropic(source)) };
}
