import { liveRequest, replayRequest, recordingMatches } from "./assets.js";
import { checkReplay } from "./backend.js";
import { decisionContract } from "./core.js";
import { experimentInfo, outputFile, reportFor, summarize, type Trial } from "./experiment.js";
import { batch } from "./heal.js";
import { runCase } from "./judge.js";
import { usageSchema } from "./metrics.js";
import { requireCalls } from "./model.js";
import type { Inference } from "./protocol.js";
import { validateChecks } from "./rules.js";
import { passedKey, type Store } from "./store.js";

export async function runSuite(
  store: Store,
  model: Inference,
  ref: string | undefined,
  { repeat, recorded, smoke, out }: { repeat: number; recorded?: boolean; smoke?: boolean; out?: string },
) {
  const cases = store.cases().filter((c) => (!ref || c.id === ref) && (!smoke || c.tier === "smoke"));
  if (!cases.length) throw new Error("No matching cases.");
  if (repeat > 1 && recorded) throw new Error("Repeated trials require live inference.");
  const save = outputFile(out);
  if (!recorded) {
    checkReplay(model, cases);
    requireCalls(model, repeat * cases.length, "Decision replay");
  }
  const inputs = cases.map((c) => {
    const input = recorded ? store.span(c.source.span_id)?.request : replayRequest(store, c);
    if (!input) throw new Error("Original recording unavailable for " + c.id);
    if (recorded) validateChecks(c.checks, input, store.schemas, c.source.step);
    return { c, input };
  });
  function metadata() {
    const models = new Set(inputs.map(({ input }) => input.model));
    const name = recorded ? (models.size === 1 ? inputs[0].input.model : undefined) : model.modelName;
    const dataset = inputs.map(({ c, input }) => {
      const request = recorded ? input : liveRequest(store, c, input);
      const key = decisionContract({ ...c, task_id: c.source.task_id, request });
      return [c.id, key.input, [...key.tools!].sort(), recorded && models.size > 1 ? key.model : undefined];
    });
    return experimentInfo(
      store,
      recorded ? "recorded" : "decision",
      dataset,
      repeat,
      recorded ? "recorded" : model.backend!,
      typeof name === "string" ? name : undefined,
    );
  }
  const info = save ? metadata() : undefined;
  const results = await batch(
    inputs.flatMap((row) => Array.from({ length: repeat }, () => row)),
    ({ c, input }) => runCase(store, model, c, { recorded, input, fresh: repeat > 1 }),
  );
  // A trace can back multiple cases. Count only the selected decision once per trial.
  const data: Trial[] = results.map(({ id, pass, stage, decision, issues }, i) => ({
    task_id: id,
    trial: (i % repeat) + 1,
    pass,
    decisions: [{ id, pass, stage, issues }],
    outcomes: [],
    violations: [],
    usage: usageSchema.parse({
      tokens: decision.tokens ?? undefined,
      output_tokens: decision.output_tokens ?? undefined,
      latency_ms: decision.latency_ms ?? undefined,
      cost_usd: decision.cost_usd ?? undefined,
      tool_calls: decision.calls.length,
    }),
  }));
  const report = info && reportFor(info, data, store.root);
  if (report) save!(report);
  const summary = report?.summary ?? summarize(data);
  for (const [index, c] of cases.entries())
    if (summary.by_task[index].rate === 1 && (!recorded || recordingMatches(store, c)))
      store.set(passedKey(c), true);
  return { results, summary, pass: summary.trials.passed === summary.trials.total };
}
