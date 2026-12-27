import { realpathSync } from "node:fs";
import { configSchema, type Config } from "./protocol.js";
import { safePath, type RuleContext } from "./context.js";
import { grade, gradeWith, compareRuns, type Evaluators, type Graded } from "./core.js";
import type { CompareOptions } from "./metrics.js";
export type { CompareOptions, Usage } from "./metrics.js";
import type { SchemaCache } from "./rules.js";

export type { Evaluator, Evaluators, Verdict } from "./core.js";
export type { Request, Decision, Checks } from "./protocol.js";
export type Evaluation = Graded["report"];
export type Comparison = ReturnType<typeof compareRuns>;
export interface EvaluationOptions {
  root?: string;
  config?: Partial<Pick<Config, "max_steps" | "max_tokens" | "max_latency_ms" | "deny_tools">>;
}

function context(options: EvaluationOptions): RuleContext {
  const root = realpathSync(options.root ?? process.cwd());
  return { root, path: (file) => safePath(root, file), config: configSchema.parse(options.config ?? {}) };
}

// Pairing data is private to a report. It must not appear in logs or JSON exports.
const pairing = new WeakMap<Evaluation, Graded["pairing"]>();
function report({ report, pairing: state }: Graded) {
  pairing.set(report, { ...state, summary: structuredClone(state.summary) });
  return report;
}

/** Grade checkpoint and outcome rows without initializing a workspace or loading a model. */
export function evaluate(
  rows: unknown,
  options: EvaluationOptions & { evaluators: Evaluators },
): Promise<Evaluation>;
export function evaluate(rows: unknown, options?: EvaluationOptions): Evaluation;
export function evaluate(rows: unknown, options: EvaluationOptions & { evaluators?: Evaluators } = {}) {
  const workspace = context(options);
  const schemas: SchemaCache = new Map();
  return options.evaluators
    ? gradeWith(workspace, rows, schemas, options.evaluators).then(report)
    : report(grade(workspace, structuredClone(rows), schemas));
}

/** Accept raw rows or in-memory reports returned by evaluate. */
export function compare(
  baseline: unknown,
  candidate: unknown,
  options: EvaluationOptions & CompareOptions = {},
): Comparison {
  const workspace = context(options);
  const schemas: SchemaCache = new Map();
  const state = (input: unknown) =>
    pairing.get(input as Evaluation) ?? grade(workspace, input, schemas).pairing;
  return structuredClone(compareRuns(state(baseline), state(candidate), options));
}
