import { checkReplay } from "./backend.js";
import { chatInput, requireCalls, textInput } from "./model.js";
import { randomUUID } from "node:crypto";
import { createTwoFilesPatch } from "diff";
import { Store, digest, passedKey } from "./store.js";
import {
  liveRequest,
  replayRequest,
  prescription,
  propose,
  stateHash,
  type Change,
  type Prescription,
} from "./assets.js";
import { runCase } from "./judge.js";
import type { Case, Inference, Result } from "./protocol.js";
import { clean, scrub } from "./privacy.js";
import {
  checkInputs,
  prepareVerification,
  type TaskVerification,
  type VerifiedInputs,
  type VerifyOptions,
} from "./verify.js";

export async function batch<T, R>(items: T[], worker: (item: T) => Promise<R>) {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += 3) {
    const group = await Promise.allSettled(items.slice(i, i + 3).map(worker));
    for (const item of group) {
      if (item.status === "rejected") throw item.reason;
      results.push(item.value);
    }
  }
  return results;
}

function prettyDiff(change: Change) {
  return createTwoFilesPatch(
    change.before === null ? "/dev/null" : "a/" + change.file,
    "b/" + change.file,
    change.before ?? "",
    change.after,
  );
}
type Attempt = {
  route: string;
  reason: string;
  trials: Result[];
  regressions: string[];
  error?: string;
};
export interface Report {
  status: "verified" | "rejected" | "harness" | "no-failure";
  target?: string;
  scope: "decision" | "decision+tasks";
  verification?: TaskVerification;
  budget: { minimum: number; controls: number; rubric_cases: number; retry_minimum: number };
  context?: "slice" | "restored";
  reproduction?: Result;
  remaining: string[];
  protected: string[];
  baseline: Result[];
  attempts: Attempt[];
  holdout?: Result[];
  after?: Result[];
  diff?: string;
}
// Bump when verification rules change. Old approvals must be rechecked, not migrated.
const verificationVersion = 6;
interface Pending {
  version: number;
  run: string;
  hash: string;
  target: string;
  doctor: Prescription;
  change: Change;
  report: Report;
  files?: VerifiedInputs;
}
function previouslyPassed(store: Store, c: Case) {
  return store.get(passedKey(c)) || store.get("passed:" + digest(c));
}
function checkProtection(store: Store, cases: Case[], remaining: string[]) {
  for (const c of cases)
    if (remaining.includes(c.id) && previouslyPassed(store, c))
      throw new Error("A newly protected case would regress: " + c.id + ". Run healer heal again.");
}
const instructions = `You diagnose a single failing agent decision. Return the narrowest reusable fix. Do not patch code, change a test, hardcode a final answer or mention any evaluator. Only return additive instructions in the original language, no markdown fences. Classify into one route:
tool: use an existing exact tool name and add one short description of its contract. Prefer this for tool choice, parameters and project-specific source selection. If the same intent can be phrased in many ways, give a conditional instruction on the tool rather than gating it on keywords.
prompt: missing global instruction or rule. Write one short, conditional imperative. Do not conflict with legitimate cases.
skill: only for specialized rules with reliable literal keywords. Use a distinctive keyword from the latest user message first, optionally followed by up to four synonyms as an array. Avoid sentence fragments and words shared with the opposite intent. State the condition in the rule.
harness: architecture, loops, budget or tool implementation failures. Give a concrete engineering recommendation in reason and no rule.
Use an empty string for unused tool or trigger. Give a short Chinese reason tied to the actual failure. Respect all historical checks. When variants are provided, the repair must also work with other wording for the same task. Avoid triggers specific to the example and respect differing output formats. If a prior candidate failed, address its counterexamples. Do not alter general safety requirements.`;

export async function heal(
  store: Store,
  model: Inference,
  targetId?: string,
  recorded = false,
  options?: VerifyOptions,
): Promise<Report> {
  const run = randomUUID();
  store.set("pending", null);
  store.set("active", run);
  const all = store.cases();
  if (!all.length) throw new Error('No cases. Record a decision and run healer flag last -m "...".');
  const holdout = all.filter((c) => c.tier === "holdout");
  const cases = all.filter((c) => c.tier !== "holdout");
  if (!cases.length || holdout.some((c) => c.id === targetId))
    throw new Error("Holdout cases can only verify a candidate. Choose a development case.");
  const selected = cases.find((c) => c.id === targetId);
  if (targetId && !selected) throw new Error("Unknown case: " + targetId);
  if (options && !selected) throw new Error("--verify-tasks requires a case ID.");
  const verify = options && selected ? await prepareVerification(store, selected, all, options) : undefined;
  checkReplay(model, all);
  // Resolve once for all verification stages. Use saved cases for history keys.
  const inputs = new Map(all.map((c) => [c, replayRequest(store, c)]));
  const live = (c: Case, patch?: Change, fresh = true) =>
    runCase(store, model, c, { input: inputs.get(c), patch, fresh });
  function checkHoldouts(patch?: Change) {
    if (!holdout.length) return;
    const key = (c: Case) => {
      const req = liveRequest(store, c, inputs.get(c)!, patch);
      return digest(c.replay ? textInput(req) : chatInput(req));
    };
    const seen = new Set(cases.map(key));
    for (const c of holdout) {
      const input = key(c);
      if (seen.has(input)) throw new Error("Duplicate holdout input: " + c.id);
      seen.add(input);
    }
  }
  checkHoldouts();
  const controls = recorded ? 1 : cases.length;
  const retry_minimum = 1 + 3 + all.length - 1 + (verify ? 1 : 0);
  const rubric_cases = all.filter((c) => c.checks.rubric?.length).length;
  const minimum = controls + retry_minimum;
  const budget = { minimum, controls, rubric_cases, retry_minimum };
  requireCalls(model, minimum, "One repair attempt");
  const hash = stateHash(store, all, model.identity);
  const baseline = await batch(cases, (c) =>
    recorded ? runCase(store, model, c, { recorded }) : live(c, undefined, false),
  );
  const report: Report = {
    budget,
    status: "no-failure",
    scope: "decision",
    baseline,
    attempts: [],
    remaining: baseline.filter((r) => !r.pass).map((r) => r.id),
    protected: [],
  };
  let target: Case | undefined;
  for (const [i, c] of cases.entries()) {
    if ((targetId && c.id !== targetId) || (recorded && baseline[i].pass)) continue;
    const current = recorded ? await live(c) : baseline[i];
    report.context = current.context;
    report.reproduction = current;
    if (!current.pass) {
      target = c;
      break;
    }
  }
  if (!target) return report;
  const failed = report.reproduction!;
  report.target = target.id;
  report.status = "rejected";
  const passing = new Set(baseline.filter((r) => r.pass && r.id !== target.id).map((r) => r.id));
  const others = cases.filter((c) => c.id !== target.id);
  for (const c of others) if (previouslyPassed(store, c)) passing.add(c.id);
  report.protected = [...passing];
  const context = (c: Case) => ({ id: c.id, complaint: c.complaint, checks: c.checks });
  // A task can have several inputs with the same contract. An existing miss on
  // another wording must not let an example-specific fix pass as verified.
  const task = target.source.task_id;
  const contract = digest(target.checks);
  const variants = task
    ? others.filter(
        (c) =>
          c.agent_id === target.agent_id &&
          c.source.task_id === task &&
          digest(c.checks) === contract &&
          report.remaining.includes(c.id),
      )
    : [];
  const guards = others.filter((c) => !variants.includes(c));
  budget.retry_minimum += 2 * variants.length;
  budget.minimum += 2 * variants.length;
  const previous: unknown[] = [];
  const req = liveRequest(store, target, inputs.get(target)!);
  for (let n = 0; n < 2; n++) {
    requireCalls(
      model,
      budget.retry_minimum + (target.checks.rubric?.length ? 3 : 0),
      "Candidate verification",
    );
    const input = {
      ...context(target),
      agent: target.agent_id,
      request: req,
      failure: failed,
      ...(variants.length && { variants: variants.map(context) }),
      history: others.filter((c) => passing.has(c.id) && c.agent_id === target.agent_id).map(context),
      previous,
    };
    const doctor = scrub(
      (await model.query(instructions, scrub(input, store.root), prescription)).value,
      store.root,
    );
    const attempt: Attempt = { route: doctor.route, reason: doctor.reason, trials: [], regressions: [] };
    report.attempts.push(attempt);
    if (doctor.route === "harness") {
      report.status = "harness";
      return report;
    }
    let patch: Change;
    try {
      patch = propose(store, target, doctor);
      if (digest(liveRequest(store, target, inputs.get(target)!, patch)) === digest(req))
        throw new Error("Patch does not change the request");
    } catch (error) {
      attempt.error = (error as Error).message;
      previous.push({ doctor, error: attempt.error });
      continue;
    }
    // Three independent model invocations. Never let a passing judge cache satisfy pass^3.
    const trials = [target, ...variants].flatMap((c) => [c, c, c]);
    attempt.trials = await batch(trials, (c) => live(c, patch));
    if (!attempt.trials.every((r) => r.pass)) {
      previous.push({ doctor, failed: attempt.trials.filter((r) => !r.pass) });
      continue;
    }
    const checks = await batch(guards, (c) => live(c, patch));
    const regressions = checks.filter((r) => !r.pass && passing.has(r.id));
    attempt.regressions = regressions.map((r) => r.id);
    if (regressions.length) {
      previous.push({
        doctor,
        regressions: regressions.map((result) => ({
          check: context(others.find((c) => c.id === result.id)!),
          before: baseline.find((r) => r.id === result.id),
          after: result,
        })),
      });
      continue;
    }
    // Only the first candidate to clear the public cases sees this final test.
    // Never feed a holdout failure back into diagnosis or a second attempt.
    if (holdout.length) {
      checkHoldouts(patch);
      report.holdout = await batch(holdout, (c) => live(c, patch));
      if (report.holdout.some((result) => !result.pass)) return report;
    }
    const checkState = () => {
      if (hash !== stateHash(store, store.cases(), model.identity) || run !== store.get("active"))
        throw new Error("Inputs changed during validation. Run heal again.");
    };
    checkState();
    // Like a holdout, business tasks run only on the final candidate, never during retries.
    if (verify) {
      report.scope = "decision+tasks";
      report.verification = await verify.run(model, patch);
      if (!report.verification.loaded || report.verification.trials.some((t) => !t.pass)) return report;
      checkState();
    }
    report.status = "verified";
    report.after = [...attempt.trials.filter((_, i) => i % 3 === 0), ...checks];
    report.remaining = checks.filter((r) => !r.pass).map((r) => r.id);
    checkProtection(store, all, report.remaining);
    report.diff = clean(prettyDiff(patch), store.root);
    const approval = {
      version: verificationVersion,
      run,
      files: verify?.files,
      target: target.id,
      doctor,
      change: patch,
      report,
    };
    store.set("pending", { ...approval, hash: digest([hash, approval]) });
    return report;
  }
  return report;
}
export function apply(store: Store, model?: Inference) {
  const verified = store.get<Pending>("pending");
  if (
    !verified ||
    verified.version !== verificationVersion ||
    verified.run !== store.get("active") ||
    verified.report.status !== "verified" ||
    !verified.report.reproduction ||
    verified.report.reproduction.pass
  )
    throw new Error("No verified patch. Run healer heal first.");
  const cases = store.cases();
  const target = cases.find((c) => c.id === verified.target);
  const { hash, ...approval } = verified;
  if (!target || hash !== digest([stateHash(store, cases, model?.identity), approval]))
    throw new Error("Inputs changed after verification. Run healer heal again.");
  if (verified.files) checkInputs(verified.files);
  checkProtection(store, cases, verified.report.remaining);
  const expected = propose(store, target, verified.doctor);
  if (digest(expected) !== digest(verified.change))
    throw new Error("Stale patch or modified file. Run healer heal again.");
  store.write(expected.file, expected.after);
  for (const c of cases)
    if (verified.report.after?.some((r) => r.id === c.id && r.pass)) store.set(passedKey(c), true);
  store.set("applied:" + verified.run, verified);
  store.set("pending", null);
  return { file: expected.file, target: verified.target };
}
