// Run the candidate in a disposable Healer workspace. The command is trusted, just as for run.
// Do not copy recordings, the original database, cases, or expected answers into that workspace.
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { binding, instructionFiles, prepare, type Change } from "./assets.js";
import { loadEvaluators, readRows } from "./input.js";
import { traceCheck } from "./judge.js";
import type { Usage } from "./metrics.js";
import { requireCalls } from "./model.js";
import { listen } from "./proxy.js";
import type { Case, Inference, Request, Span } from "./protocol.js";
import { prepareTasks, runTrial } from "./runner.js";
import { digest, Store, yaml } from "./store.js";
import type { Trial } from "./experiment.js";

export type VerifyOptions = { tasks: string; command: string[]; evaluator?: string; timeout?: number };
type VerifiedTrial = Trial & { trace_error?: string };
export type TaskVerification = { target: string; loaded: boolean; trials: VerifiedTrial[]; calls: number };
export type VerifiedInputs = { file: string; hash: string }[];

function fingerprint(file: string) {
  if (!statSync(file).isFile()) throw new Error("Expected a verification file");
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}
export function checkInputs(files: VerifiedInputs) {
  if (files.some(({ file, hash }) => fingerprint(file) !== hash))
    throw new Error("Task verification inputs changed. Run healer heal again.");
}

const payload = (r: Request) => digest([r.messages, r.tools ?? []]);

// A matching answer (or a flag in worker output) isn't evidence of injection. Match a completed
// SDK turn to the request observed by our non-injecting gateway, including the actual edit.
function loaded(store: Store, target: Case, patch: Change, span: Span) {
  if (
    span.agent_id !== target.agent_id ||
    !span.response ||
    span.error ||
    span.recording_error ||
    !span.request
  )
    return false;
  if (store.config.prompts[target.agent_id] === patch.file)
    return span.request.messages.some(
      (m) =>
        ["system", "developer"].includes(m.role) &&
        typeof m.content === "string" &&
        m.content.includes(patch.after.trim()),
    );
  if (!span.base_request) return false;
  const original = payload(prepare(store, target.agent_id, span.base_request));
  const expected = payload(prepare(store, target.agent_id, span.base_request, patch));
  return original !== expected && expected === payload(span.request);
}

export async function prepareVerification(store: Store, target: Case, cases: Case[], options: VerifyOptions) {
  const timeout = options.timeout ?? store.config.timeout_ms;
  if (
    !options.command[0] ||
    !options.tasks ||
    !Number.isInteger(timeout) ||
    timeout < 1 ||
    timeout > 2147483647
  )
    throw new Error("Use heal <case> --verify-tasks tasks.jsonl -- <command> with a valid timeout");
  for (const agent of new Set(cases.map((c) => c.agent_id))) binding(store, agent);
  const paths = [resolve(options.tasks)];
  if (options.evaluator !== undefined) paths.push(resolve(options.evaluator));
  // Preserve PATH executables. Only resolve the entry point, never turn output arguments
  // into absolute paths back into the original project.
  const command = [...options.command];
  const interpreter = /^(?:node(?:js)?|python(?:\d+(?:\.\d+)?)?|bash|sh|zsh|tsx|bun)(?:\.exe)?$/i.test(
    basename(command[0]),
  );
  if (/[\\/]/.test(command[0])) {
    command[0] = resolve(command[0]);
    if (!interpreter) paths.push(command[0]);
  }
  if (interpreter && command[1] && !command[1].startsWith("-")) {
    command[1] = resolve(command[1]);
    paths.push(command[1]);
  }
  const files = paths.map((file) => ({ file, hash: fingerprint(file) }));
  const evaluators = (await loadEvaluators(options.evaluator)) ?? {};
  const tasks = prepareTasks(readRows(options.tasks), evaluators, store.schemas);
  const id = target.source.task_id ?? target.id;
  if (!tasks.some((t) => t.task_id === id)) throw new Error("Missing verification task: " + id);
  if (target.replay) throw new Error("Task verification requires Chat Completions.");
  return {
    files,
    async run(model: Inference, patch: Change) {
      checkInputs(files);
      requireCalls(model, 1, "Target task verification");
      const report: TaskVerification = { target: id, loaded: false, trials: [], calls: 0 };
      const instructions = instructionFiles(store, cases).map((file) => [file, store.read(file)] as const);
      for (const task of tasks) {
        const root = mkdtempSync(join(tmpdir(), "healer-verify-"));
        let stage: Store | undefined;
        try {
          stage = new Store(root);
          stage.config = structuredClone(store.config);
          stage.write(".eval/config.yaml", yaml(store.config));
          for (const [file, content] of instructions) {
            if (content !== undefined) stage.write(file, content);
          }
          stage.write(patch.file, patch.after);
          const sent: string[] = [];
          const turns: Usage[] = [];
          let error = false;
          const proxy = await listen(stage, model, {
            agent: target.agent_id,
            record: false,
            port: 0,
            singleTask: true,
            onTurn(input, result) {
              report.calls++;
              if (!result) error = true;
              else {
                sent.push(payload(input));
                const { tokens, output_tokens, cost_usd } = result;
                turns.push({ tokens, output_tokens, cost_usd });
              }
            },
          });
          try {
            const trial: VerifiedTrial = await runTrial(stage, task, command, 1, {
              timeout,
              evaluators,
              schemas: store.schemas,
              worker: {
                turns,
                cwd: stage.root,
                env: { ...proxy.env, PWD: stage.root, PYTHONDONTWRITEBYTECODE: "1" },
              },
            });
            if (error) throw new Error("A verification model call failed for " + task.task_id);
            const spans = stage.spans(proxy.trace_id);
            // Compare multisets. Concurrent requests can finish in either order, and a
            // later instrumented call must never cover up a missed or duplicated turn.
            const llms = spans.filter((s) => s.kind === "llm");
            const recorded = llms.map((s) => s.request && payload(s.request));
            const paired = isDeepStrictEqual(sent.sort(), recorded.sort());
            const primary = task.task_id === id;
            if (primary) report.loaded = paired && llms.some((s) => loaded(store, target, patch, s));
            if (spans.length) {
              const result = traceCheck(stage, primary ? target : { checks: {} }, spans);
              trial.trace_error = result.error ?? result.problem;
            }
            if (!paired && !primary) trial.trace_error ??= "SDK and gateway turns do not match";
            if (trial.trace_error) trial.pass = false;
            report.trials.push(trial);
          } finally {
            await proxy.close();
          }
        } finally {
          stage?.close();
          rmSync(root, { recursive: true, force: true });
        }
      }
      checkInputs(files);
      return report;
    },
  };
}
