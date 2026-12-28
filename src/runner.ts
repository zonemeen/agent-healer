import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { checkpoint, evaluatorFor, grade, gradeWith, outcomeValue, type Evaluators } from "./core.js";
import { experimentInfo, reportFor, type Trial } from "./experiment.js";
import { checkTokenCounts, measure, usageSchema, type Usage } from "./metrics.js";
import { digest, type RuleContext } from "./context.js";
import { id } from "./protocol.js";
import { validateChecks, type SchemaCache } from "./rules.js";

const taskSchema = z.strictObject({
  task_id: id,
  input: outcomeValue,
  expected: z
    .record(id, outcomeValue)
    .refine((items) => Object.keys(items).length > 0, "Expected at least one outcome"),
  evaluators: z.record(id, id).optional(),
  decisions: z.record(id, checkpoint.pick({ agent_id: true, checks: true, expected_tools: true })).optional(),
});
type Task = z.infer<typeof taskSchema>;
const output = z.strictObject({
  actual: z.record(id, outcomeValue),
  usage: usageSchema.omit({ latency_ms: true }).optional(),
  decisions: z
    .record(
      id,
      z.strictObject({
        request: z.unknown(),
        response: z.unknown(),
        protocol: checkpoint.shape.protocol,
      }),
    )
    .optional(),
});

export function prepareTasks(input: unknown, evaluators: Evaluators, schemas: SchemaCache) {
  const tasks = z.array(taskSchema).min(1).parse(input);
  const seen = new Set<string>();
  for (const task of tasks) {
    if (seen.has(task.task_id)) throw new Error("Duplicate task: " + task.task_id);
    seen.add(task.task_id);
    for (const [key, name] of Object.entries(task.evaluators ?? {})) {
      if (!Object.hasOwn(task.expected, key))
        throw new Error("Unknown outcome in " + task.task_id + ": " + key);
      evaluatorFor(evaluators, name);
    }
    for (const { checks, expected_tools } of Object.values(task.decisions ?? {}))
      validateChecks(checks, undefined, schemas, 1, expected_tools);
  }
  return tasks;
}

// One command per sample. No shell, no answer key, no implicit retries of business actions.
type TrialOptions = {
  timeout: number;
  model?: string;
  evaluators: Evaluators;
  schemas: SchemaCache;
  worker?: { cwd: string; env: NodeJS.ProcessEnv; turns: Usage[] };
};
function execute(
  [program, ...args]: string[],
  { task_id, input }: Task,
  { timeout, model, worker }: TrialOptions,
) {
  const env: NodeJS.ProcessEnv = { ...process.env, HEALER_TRACE_ID: randomUUID(), ...worker?.env };
  delete env.HEALER_OPENAI_API_KEY;
  if (worker) {
    delete env.CODEX_API_KEY;
    delete env.HEALER_PROXY_KEY;
    delete env.HEALER_OPENAI_BASE_URL;
  }
  if (model) env.HEALER_MODEL = model;
  return new Promise<string>((resolve, reject) => {
    const grouped = process.platform !== "win32";
    const child = spawn(program, args, {
      env,
      cwd: worker?.cwd,
      detached: grouped,
      stdio: ["pipe", "pipe", "ignore"],
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let error: string | undefined;
    function stop(reason: string) {
      if (error) return;
      error = reason;
      try {
        if (grouped && child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        /* process already exited */
      }
    }
    const abort = () => stop("Interrupted");
    process.once("SIGINT", abort);
    process.once("SIGTERM", abort);
    const timer = setTimeout(() => stop("Command timed out"), timeout);
    child.once("error", () => {
      error = "Could not start command";
    });
    child.stdin.once("error", () => stop("Cannot deliver task input"));
    child.stdout.once("error", () => stop("Cannot read command output"));
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 8 * 1024 * 1024) stop("Output exceeds 8 MiB");
      else chunks.push(chunk);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      process.off("SIGINT", abort);
      process.off("SIGTERM", abort);
      if (error || code !== 0)
        reject(new Error(task_id + ": " + (error ?? "Command exited with " + (signal ?? code))));
      else resolve(Buffer.concat(chunks).toString("utf8"));
    });
    child.stdin.end(JSON.stringify({ task_id, input }) + "\n");
  });
}

export async function runTrial(
  workspace: RuleContext,
  task: Task,
  command: string[],
  trial: number,
  options: TrialOptions,
): Promise<Trial> {
  const { evaluators, schemas } = options;
  const { task_id, input } = task;
  const start = performance.now();
  const raw = await execute(command, task, options);
  const latency_ms = Math.round(performance.now() - start);
  let answer: z.infer<typeof output>;
  try {
    answer = output.parse(JSON.parse(raw));
  } catch {
    throw new Error(task_id + ": Expected one JSON object with actual results on stdout");
  }
  const usage = { ...answer.usage, latency_ms };
  checkTokenCounts(usage, task_id);
  // A worker can omit usage. Enforce the lower bound observed at the gateway, without
  // reporting partial sums as a complete measurement or double-counting SDK usage.
  const turns = options.worker?.turns;
  let observed = 0;
  if (turns?.length) {
    usage.steps = Math.max(usage.steps ?? 0, turns.length);
    const summary = measure(turns);
    for (const name of ["tokens", "output_tokens", "cost_usd"] as const) {
      const m = summary[name];
      if (m?.measured === turns.length) usage[name] = Math.max(usage[name] ?? 0, m.total);
    }
    observed = turns.reduce((sum, turn) => sum + (turn.tokens ?? turn.output_tokens ?? 0), 0);
    checkTokenCounts(usage, task_id);
  }
  const violations: Trial["violations"] = [];
  if (Math.max(observed, usage.tokens ?? usage.output_tokens ?? 0) > workspace.config.max_tokens)
    violations.push("tokens");
  if ((usage.steps ?? 0) > workspace.config.max_steps) violations.push("steps");
  if (latency_ms > workspace.config.max_latency_ms) violations.push("latency_ms");
  const records = [];
  const missing = [];
  for (const [key, check] of Object.entries(task.decisions ?? {})) {
    if (!answer.decisions || !Object.hasOwn(answer.decisions, key)) missing.push(key);
    else records.push({ id: key, task_id, ...check, ...answer.decisions[key] });
  }
  for (const key of Object.keys(answer.decisions ?? {}))
    if (!Object.hasOwn(task.decisions ?? {}, key)) throw new Error(task_id + ": Unexpected decision " + key);
  const outcomes = Object.fromEntries(
    Object.entries(task.expected).map(([name, expected]) => [
      name,
      {
        expected,
        actual: Object.hasOwn(answer.actual, name) ? answer.actual[name] : undefined,
        evaluator:
          task.evaluators && Object.hasOwn(task.evaluators, name) ? task.evaluators[name] : undefined,
      },
    ]),
  );
  records.push({ task_id, input, outcomes });
  const { report } = task.evaluators
    ? await gradeWith(workspace, records, schemas, evaluators)
    : grade(workspace, records, schemas);
  const decisions: Trial["decisions"] = [
    ...report.results.map(({ id, pass, stage, issues }) => ({ id, pass, stage, issues })),
    ...missing.map((id) => ({ id, pass: false, stage: "missing" as const })),
  ];
  const task_passed = report.summary.tasks.passed === 1;
  const pass = !report.failed && !missing.length && !violations.length;
  const checks = report.outcomes.map(({ name, pass, missing, score }) => ({ name, pass, missing, score }));
  return { task_id, trial, pass, task_passed, decisions, outcomes: checks, usage, violations };
}

export async function runTasks(
  workspace: RuleContext,
  input: unknown,
  command: string[],
  options: {
    timeout?: number;
    evaluators?: Evaluators;
    repeat?: number;
    model?: string;
    evaluatorHash?: string;
  } = {},
) {
  const {
    timeout = workspace.config.timeout_ms,
    evaluators = {},
    repeat = 1,
    model = process.env.HEALER_MODEL,
  } = options;
  if (
    model !== undefined &&
    (!model.trim() || /[\r\n]/.test(model) || model === process.env.HEALER_OPENAI_API_KEY)
  )
    throw new Error("Invalid model name");
  if (!command[0]) throw new Error("Use healer run tasks.jsonl -- <command>");
  if (timeout > 2147483647) throw new Error("Timeout is too large");
  const schemas: SchemaCache = new Map();
  const tasks = prepareTasks(input, evaluators, schemas);
  const dataset = [tasks.map((t) => digest(t)).sort(), options.evaluatorHash];
  const info = experimentInfo(workspace, "task", dataset, repeat, "external", model);
  const data: Trial[] = [];
  for (const task of tasks)
    for (let trial = 1; trial <= repeat; trial++)
      data.push(await runTrial(workspace, task, command, trial, { timeout, model, evaluators, schemas }));
  return reportFor(info, data, workspace.root);
}
