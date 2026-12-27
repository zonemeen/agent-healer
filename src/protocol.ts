import { z } from "zod";

export const id = z
  .string()
  .regex(/^[a-zA-Z0-9][\w.-]{0,79}$/, "Use a short name with letters, digits, - or _.");
export const record = z.record(z.string(), z.unknown());
export const configSchema = z.strictObject({
  model: z.literal("gpt-6.2-sol").default("gpt-6.2-sol"),
  effort: z.literal("high").default("high"),
  max_calls: z.int().positive().default(32),
  timeout_ms: z.int().positive().default(120000),
  max_steps: z.int().positive().default(30),
  max_tokens: z.int().positive().default(60000),
  max_latency_ms: z.int().positive().default(120000),
  deny_tools: z.array(z.string()).default([]),
  prompts: z.record(id, z.string()).default({}),
});
export type Config = z.infer<typeof configSchema>;

export const message = z.looseObject({ role: z.string(), content: z.unknown().optional() });
export const toolSchema = z.looseObject({
  type: z.literal("function").optional(),
  function: z.looseObject({
    name: z.string().min(1),
    description: z.string().nullable().optional(),
    parameters: record.optional(),
  }),
});
export const request = z.looseObject({
  messages: z.array(message).min(1),
  tools: z.array(toolSchema).nullish(),
});
export type Request = z.infer<typeof request>;
export const decisionSchema = z.strictObject({
  content: z.string(),
  calls: z.array(
    z.strictObject({
      name: z.string(),
      arguments: z.string(),
    }),
  ),
});
export type Decision = z.infer<typeof decisionSchema> & {
  tokens?: number;
  output_tokens?: number;
  cost_usd?: number;
  latency_ms?: number;
};
export interface Span {
  v: 1;
  trace_id: string;
  span_id: string;
  parent_span_id?: string | null;
  agent_id: string;
  source: string;
  kind: "llm" | "agent" | "tool" | "node";
  started: number;
  ended?: number;
  request?: Request;
  base_request?: Request;
  response?: Decision;
  name?: string;
  input?: unknown;
  output?: unknown;
  error?: string;
  recording_error?: boolean;
  commit?: string;
}
const toolCheck = z.strictObject({
  tool: z.string().min(1),
  args_match: z.string().optional(),
  args: record.optional(),
  args_schema: record.optional(),
});
export const checksSchema = z
  .strictObject({
    call_count: z.int().nonnegative().optional(),
    must_call: z.array(z.union([z.string().min(1), toolCheck])).optional(),
    must_not_call: z.array(z.string().min(1)).optional(),
    must_call_before: toolCheck
      .extend({ before_tool: z.string().min(1), before_args_match: z.string().min(1).optional() })
      .optional(),
    contains: z.array(z.string().min(1)).optional(),
    output_schema: record.optional(),
    rubric: z.array(z.string().min(1)).max(5).optional(),
  })
  .refine(
    (c) => Object.values(c).some((v) => (Array.isArray(v) ? v.length > 0 : v !== undefined)),
    "At least one check is required",
  );
export type Checks = z.infer<typeof checksSchema>;
export const caseSchema = z.strictObject({
  version: z.literal(1),
  id,
  agent_id: id,
  complaint: z.string().min(1),
  replay: z.literal("codex-text").optional(),
  source: z.strictObject({
    task_id: id.optional(),
    trace_id: z.string(),
    span_id: z.string(),
    step: z.int().positive(),
    commit: z.string().optional(),
  }),
  tier: z.enum(["smoke", "full", "holdout"]).default("smoke"),
  cluster: z.string(),
  request,
  checks: checksSchema,
});
export type Case = z.infer<typeof caseSchema>;

export interface Result {
  scope: "decision" | "recorded-trace";
  context?: "slice" | "restored";
  usage?: { steps: number; tokens?: number; latency_ms?: number };
  id: string;
  span_id: string;
  pass: boolean;
  stage: "invariant" | "outcome" | "rubric" | "passed";
  reasons: string[];
  issues?: string[];
  decision: Decision;
  evidence?: { question: string; yes: boolean; span_id: string; quote: string }[];
  cached?: boolean;
}
export interface Inference {
  readonly backend?: "offline" | "codex" | "openai";
  readonly modelName?: string;
  readonly identity?: string;
  chat?(body: Request): Promise<Decision>;
  readonly limit?: number;
  readonly calls?: number;
  text?(system: string, prompt: string): Promise<Decision>;
  query<T>(
    instruction: string,
    data: unknown,
    schema: z.ZodType<T>,
  ): Promise<{ value: T; tokens?: number; output_tokens?: number; latency_ms: number }>;
}
export const toolsOf = (req: Request) => req.tools?.map((t) => t.function.name) ?? [];
export function getText(content: unknown) {
  return typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((x) => x?.text ?? "").join("\n")
      : "";
}
export function userText(req: Request) {
  return getText(req.messages.findLast((m) => m.role === "user")?.content);
}

// Some native CLI workloads change behavior when wrapped in the chat decision schema.
const nativeInput = z.strictObject({
  model: z.string().min(1),
  reasoning_effort: z.string().min(1),
  messages: z.tuple([
    z.strictObject({ role: z.literal("system"), content: z.string().min(1) }),
    z.strictObject({ role: z.literal("user"), content: z.string().min(1) }),
  ]),
});
export function textInput(req: Request, live = true) {
  const parsed = nativeInput.safeParse(req);
  if (!parsed.success)
    throw new Error(
      "codex-text requires a model, reasoning_effort and exactly two text messages (system, user) without tools or other parameters",
    );
  if (live && (req.model !== "gpt-6.2-sol" || req.reasoning_effort !== "high"))
    throw new Error("codex-text replay requires gpt-6.2-sol / high. Other recordings are audit-only.");
  const [system, user] = parsed.data.messages;
  return [system.content, user.content] as const;
}
