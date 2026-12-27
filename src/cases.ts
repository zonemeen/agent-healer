import { runCase } from "./judge.js";
import { z } from "zod";
import {
  checksSchema,
  toolsOf,
  type Checks,
  type Case,
  type Span,
  type Inference,
  type Request,
} from "./protocol.js";
import { bindingKey, markPrompt } from "./assets.js";
import { Store, digest } from "./store.js";
import { clean, slice, scrub } from "./privacy.js";

type Turn = Span & { step: number; request: Request; response: NonNullable<Span["response"]> };
export type FlagOptions = {
  holdout?: boolean;
  id?: string;
  step?: number;
  agent?: string;
  must?: string;
  forbid?: string;
  before?: string;
  args?: string;
  contains?: string;
  rubric?: string[];
};
const plan = z.strictObject({
  step: z.number(),
  tool: z.string(),
  args_match: z.string(),
  before_tool: z.string(),
  forbid: z.string(),
  contains: z.string(),
  rubric: z.array(z.string()),
});
function compile(options: FlagOptions): Checks | undefined {
  const { must, forbid, before, args, contains, rubric } = options;
  if (!must && (before || args)) throw new Error("--before and --args need --must-call");
  if (!must && !forbid && !contains && !rubric?.length) return;
  const expected = args ? { tool: must!, args_match: args } : { tool: must! };
  return checksSchema.parse({
    ...(must && before
      ? { must_call_before: { ...expected, before_tool: before } }
      : must
        ? { must_call: [args ? expected : must] }
        : {}),
    ...(forbid ? { must_not_call: [forbid] } : {}),
    ...(contains ? { contains: [contains] } : {}),
    ...(rubric?.length ? { rubric } : {}),
  });
}
function simple(message: string, names: string[]): FlagOptions | undefined {
  const read = names.find((n) => /^(read|read_file)$/.test(n));
  const edit = names.find((n) => /^(edit|edit_file|write|write_file)$/.test(n));
  const file = message.match(/[\w./-]+\.(?:json|ya?ml|txt|md|toml|ts|py)\b/i)?.[0];
  if (
    read &&
    edit &&
    file &&
    /(改|编辑|写|edit|write)/i.test(message) &&
    /(先读|先看|读取|read.+before)/i.test(message)
  )
    return { must: read, args: file, before: edit };
  if (
    read &&
    file &&
    /(先读|先用\s*read|未读|没(?:有)?读|must read)/i.test(message) &&
    !/(不要|不应|禁止|不能|不必|不需要)/.test(message)
  )
    return { must: read, args: file };
  const named = names.filter((n) => message.split(/[^\w.-]+/).includes(n));
  const arg = message.match(
    /(?:应(?:该)?|必须|需要|请)(?:传入|传|用|使用|设置)?\s*([a-zA-Z_][\w.-]*)\s*=\s*["']?([\w.-]+)["']?/,
  );
  if (named.length === 1 && arg && !/不应|不能|禁止/.test(message))
    return { must: named[0], args: arg[1] + "=" + arg[2] };
  if (
    named.length === 1 &&
    !file &&
    !/参数|路径|包含|传入|字段|instead|before|之后|之前|先|\bwith\b/i.test(message)
  ) {
    if (/禁止|不能调用|不[应该要]+调用|must not call|never call/i.test(message)) return { forbid: named[0] };
    if (/必须调用|没[有]?调用|未调用|must call|did not call/i.test(message)) return { must: named[0] };
  }
}
async function infer(
  model: Inference,
  turns: Turn[],
  message: string,
  options: FlagOptions,
  prior?: Checks,
  desiredPass?: boolean,
) {
  const names = [...new Set(turns.flatMap((s) => toolsOf(s.request)))];
  const explicit = compile(options);
  const quick = explicit ?? (!prior ? compile(simple(message, names) ?? {}) : undefined);
  if (quick) return { checks: quick, step: options.step };
  const steps = turns.map((s) => ({
    step: s.step,
    agent: s.agent_id,
    last: s.request.messages.at(-1),
    decision: s.response,
    tools: toolsOf(s.request),
  }));
  const { value } = await model.query(
    `Compile the complaint into a regression test for ONE assistant decision. Select the earliest causal step (1-based), respect any requestedStep. If previous checks are supplied, revise them to implement the user's calibration.
Use tool for the required next function. For an unambiguous field use args_match as key=value. Otherwise use a literal required argument substring only, no regex. Use before_tool only if the required tool must precede that action. Use forbid to prohibit one function. Use contains for literal required text, never for a paraphrase. Use exact names from available tools. Prefer deterministic checks. Only if semantic judgment remains necessary, add 3 to 5 independent yes/no questions, each true of a good next decision. Do not require future turns in this step. Empty strings/[] for unused fields. Do not prescribe facts or constraints absent from the complaint.`,
    { complaint: message, requestedStep: options.step, previous: prior, desiredPass, steps },
    plan,
  );
  const checks = compile({
    must: value.tool,
    forbid: value.forbid,
    args: value.args_match,
    before: value.before_tool,
    contains: value.contains,
    rubric: value.rubric,
  });
  if (!checks) throw new Error("No usable checks. Specify --must-call, --forbid, --contains or --rubric.");
  return { checks, step: options.step ?? value.step };
}
function choose(turns: Turn[], checks: Checks) {
  const before = checks.must_call_before?.before_tool;
  const required = checks.must_call?.[0];
  const name = typeof required === "string" ? required : required?.tool;
  const target = before ?? checks.must_not_call?.[0] ?? name;
  if (target) {
    let candidates = turns.filter((s) => s.response.calls.some((t) => t.name === target));
    if (!candidates.length && (name || before))
      candidates = turns.filter((s) => toolsOf(s.request).includes(name ?? checks.must_call_before!.tool));
    if (candidates.length > 1)
      throw new Error("Ambiguous tool step. Choose --step from " + candidates.map((s) => s.step).join(", "));
    if (candidates.length) return candidates[0].step;
  }
  return turns.at(-1)!.step;
}

// Generated checks use typed fields only when the actual contract identifies them.
function refineArgs(checks: Checks, req: Request) {
  const wanted = checks.must_call_before ?? checks.must_call?.[0];
  if (!wanted || typeof wanted === "string" || !wanted.args_match) return;
  const schema = req.tools?.find((t) => t.function.name === wanted.tool)?.function.parameters;
  const fields = schema?.properties as Record<string, { type?: string }> | undefined;
  if (!fields) return;
  const literal = wanted.args_match;
  const named = literal.match(/^([\w.-]+)=(.+)$/s);
  const keys = Object.keys(fields);
  const key =
    named?.[1] ??
    (keys.length === 1
      ? keys[0]
      : keys.find(
          (k) =>
            ["path", "file_path"].includes(k) &&
            Array.isArray(schema?.required) &&
            schema.required.length === 1 &&
            schema.required[0] === k,
        ));
  if (!key || !Object.hasOwn(fields, key) || (!named && /[*"{}]/.test(literal))) return;
  const raw = named?.[2] ?? literal;
  const type = fields[key]?.type;
  let value: unknown;
  if (type === "string") value = raw;
  else if (type === "boolean" && /^(true|false)$/.test(raw)) value = raw === "true";
  else if (
    (type === "number" || type === "integer") &&
    /^-?\d+(?:\.\d+)?$/.test(raw) &&
    Number.isFinite(Number(raw)) &&
    (type === "number" || Number.isSafeInteger(Number(raw)))
  )
    value = Number(raw);
  else return;
  wanted.args = { [key]: value };
  delete wanted.args_match;
}

export function validateChecks(checks: Checks, available: string[], step: number) {
  const required = checks.must_call?.map((t) => (typeof t === "string" ? t : t.tool)) ?? [];
  if (checks.must_call_before)
    required.push(checks.must_call_before.tool, checks.must_call_before.before_tool);
  for (const name of [...required, ...(checks.must_not_call ?? [])]) {
    if (!available.includes(name))
      throw new Error("Unknown tool at step " + step + ": " + name + ". Check --step.");
  }
  if (required.some((n) => checks.must_not_call?.includes(n))) throw new Error("Contradictory checks");
}
function cluster(checks: Checks) {
  const call = checks.must_call?.[0];
  return checks.must_call_before
    ? "order:" + checks.must_call_before.tool
    : call
      ? "tool:" + (typeof call === "string" ? call : call.tool)
      : checks.must_not_call
        ? "forbidden:" + checks.must_not_call[0]
        : checks.rubric
          ? "rubric"
          : "output";
}
export async function flag(
  store: Store,
  model: Inference,
  trace: string,
  message: string,
  options: FlagOptions = {},
) {
  const turns = store
    .trace(trace)
    .filter((s) => s.kind === "llm")
    .map((s, i) => ({ ...s, step: i + 1 }))
    .filter(
      (s): s is Turn => !!s.request && !!s.response && (!options.agent || s.agent_id === options.agent),
    );
  if (!turns.length) throw new Error("No complete model turn for this agent.");
  const complaint = clean(message.trim(), store.root);
  const safe = turns.map((t) => ({
    ...t,
    request: slice(t.request, store.root),
    response: scrub(t.response, store.root),
  }));
  const compiled = await infer(model, safe, complaint, scrub(options, store.root));
  const step = compiled.step ?? choose(turns, compiled.checks);
  const turn = turns.find((t) => t.step === step);
  if (!turn)
    throw new Error("Step unavailable. Choose a complete step from " + turns.map((t) => t.step).join(", "));
  const req = turn.base_request ?? turn.request;
  const checks = scrub(compiled.checks, store.root);
  refineArgs(checks, req);
  const c = buildCase(store, turn, complaint, checks, options.id);
  if (options.holdout) c.tier = "holdout";
  store.saveCase(c);
  return c;
}
export function buildCase(store: Store, turn: Turn, complaint: string, checks: Checks, caseId?: string) {
  const req = structuredClone(turn.base_request ?? turn.request);
  const slot = markPrompt(store, turn.agent_id, req);
  const group = cluster(checks);
  const cases = store.cases();
  const existing = cases.filter((c) => c.tier === "smoke");
  const c: Case = {
    version: 1,
    id: caseId ?? "case-" + digest([turn.span_id, complaint]).slice(0, 10),
    agent_id: turn.agent_id,
    complaint,
    source: {
      trace_id: turn.trace_id,
      span_id: turn.span_id,
      step: turn.step,
      ...(turn.commit ? { commit: turn.commit } : {}),
    },
    tier: existing.length < 15 && existing.filter((e) => e.cluster === group).length < 2 ? "smoke" : "full",
    cluster: group,
    request: slice(req, store.root),
    checks,
  };
  validateChecks(c.checks, toolsOf(c.request), c.source.step);
  if (cases.some((saved) => saved.id === c.id)) throw new Error("Case already exists: " + c.id);
  if (slot) store.set(bindingKey(c), scrub(slot, store.root));
  return c;
}
export async function calibrate(
  store: Store,
  model: Inference,
  c: Case,
  message: string,
  options: FlagOptions,
) {
  const verdict = await runCase(store, model, c, { recorded: true });
  if (verdict.stage === "invariant")
    throw new Error("A safety or budget failure cannot be flipped by changing a case.");
  const old = store.span(c.source.span_id)!;
  const t: Turn = {
    step: 1,
    v: 1,
    kind: "llm",
    agent_id: c.agent_id,
    source: "calibration",
    trace_id: c.source.trace_id,
    span_id: c.source.span_id,
    request: c.request,
    response: scrub(old.response!, store.root),
    started: Date.now(),
  };
  const complaint = clean(message, store.root);
  const updated = await infer(model, [t], complaint, { ...options, step: 1 }, c.checks, !verdict.pass);
  const checks = scrub(updated.checks, store.root);
  refineArgs(checks, c.request);
  if (digest(c.checks) === digest(checks))
    throw new Error("No change to checks. Give a specific correction.");
  const next = { ...c, complaint, checks, cluster: cluster(checks) };
  validateChecks(next.checks, toolsOf(next.request), next.source.step);
  const changed = await runCase(store, model, next, { recorded: true });
  if (changed.pass === verdict.pass)
    throw new Error("The correction did not flip the original verdict. Case unchanged.");
  store.saveCase(next, true);
  return next;
}
