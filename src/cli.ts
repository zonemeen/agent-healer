import { readFileSync, statSync, writeFileSync } from "node:fs";
import { audit, auditLines } from "./audit.js";
import { doctor } from "./doctor.js";
import { loadEvaluators, readRows } from "./input.js";
import { comparisonOptions, usageLines } from "./metrics.js";
import { compareExperiments, outputFile, type summarize, type Trial } from "./experiment.js";
import { digest } from "./context.js";
import { runTasks } from "./runner.js";
import { probe } from "./probe.js";
import { parseArgs } from "node:util";
import { Store, readRules } from "./store.js";
import { id, type Result } from "./protocol.js";
import { inference } from "./backend.js";
import { proxy } from "./proxy.js";
import { flag, calibrate } from "./cases.js";
import { runSuite } from "./suite.js";
import { heal, apply } from "./heal.js";
import { clean, scrub } from "./privacy.js";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const help = `Agent Healer ${version}  ·  HEALER_BACKEND=offline | codex (default) | openai

healer doctor [--live]
healer init [--example]
healer proxy [--agent NAME] [--no-record] [--port N] -- <command> [args...]
healer trace [last|trace_id]
healer probe <checkpoints.json>
healer run <tasks.jsonl> [--repeat N] [--model NAME] [--out run.json] [--timeout-ms N]
  [--evaluator ./checks.mjs] -- <command> [args...]
healer compare <baseline.json> <candidate.json> [--allow-model-change] [--max-increase tokens=20%]
healer audit <checkpoints.json> [--evaluator ./checks.mjs] [--against baseline.json | --save CHECKPOINT_ID -m "reason" [--holdout]]
healer flag [last|trace_id] -m "complaint" [--id NAME] [--step N] [--agent NAME] [--holdout]
healer test [case_id] [--recorded] [--smoke] [--repeat N] [--out run.json]
healer heal [case_id] [--recorded]
healer heal <case_id> --verify-tasks <tasks.jsonl> [--recorded] [--timeout-ms N]
  [--evaluator ./checks.mjs] -- <command> [args...]
healer apply
healer calibrate <case_id> --flip -m "correction"

Optional explicit checks for flag and calibrate
  --must-call TOOL [--args LITERAL] [--before TOOL]
  --forbid TOOL  --contains TEXT  --rubric QUESTION (repeatable)

Use HEALER_BACKEND=offline to disable model calls. For openai, set
HEALER_OPENAI_BASE_URL, HEALER_OPENAI_MODEL and HEALER_OPENAI_API_KEY in the environment.
doctor --live checks settings or login without calling a model.
Use --json for structured output. --max-calls N caps model requests per command.
--against fails on new regressions. Omit it to require every check to pass.
For compare and audit --against, --allow-model-change permits different named models.
--max-increase accepts tokens, output_tokens, cost_usd, tool_calls, steps or latency_ms (p95).
run executes your command once per trial. It may call real models or change business state.
--verify-tasks runs a trusted test worker once per task after decision checks and holdouts.
Include the source task ID (or case ID). Use the SDK and the provided local Chat Completions
endpoint. Each task has a temporary cwd and HEALER_ROOT. External actions are not sandboxed.
--holdout reserves a case for the final check after a candidate passes development cases.
--recorded grades the captured decision. heal rechecks the target live before proposing a change.
Live test and heal restore redacted history from matching local recordings when available.
--no-record delegates recording and rule injection to the SDK/extension.
Without a command, proxy prints the local OpenAI endpoint and ephemeral key.`;
function positive(value: string | undefined, fallback?: number) {
  if (value === undefined) return fallback;
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new Error("Expected a positive integer");
  return Number(value);
}
function status(results: { pass: boolean }[]) {
  return results.filter((r) => r.pass).length + "/" + results.length;
}
function summaryLines(summary: ReturnType<typeof summarize>) {
  const lines = [summary.consistent.passed + "/" + summary.consistent.total + " cases passed every trial"];
  if (summary.tasks.total) {
    const { decisions, outcomes, tasks } = summary;
    if (decisions.total) lines.push(`${decisions.passed}/${decisions.total} decision checks passed`);
    lines.push(`${outcomes.passed}/${outcomes.total} outcome checks passed`);
    lines.push(`${tasks.passed}/${tasks.total} business tasks passed`);
  }
  if (summary.unstable.length) lines.push("Unstable · " + summary.unstable.join(", "));
  for (const [name, metric] of Object.entries(summary.usage)) {
    const field = name === "latency_ms" ? "p95" : "mean";
    lines.push(
      name +
        " " +
        field +
        " · " +
        Number(metric[field].toPrecision(6)) +
        " (" +
        metric.measured +
        "/" +
        summary.trials.total +
        " measured)",
    );
  }
  return lines;
}
function resultLine(r: Result) {
  return (
    (r.pass ? "PASS " : "FAIL ") +
    r.id +
    " [" +
    r.stage +
    "] " +
    (r.context ? "(" + r.context + ") " : "") +
    r.reasons.join(" · ") +
    (r.cached ? " (cached)" : "")
  );
}
function trialLine(row: Trial & { trace_error?: string }, repeat = 1) {
  const failed = [
    ...(row.trace_error ? [row.trace_error] : []),
    ...row.violations.map((name) => name + " (over limit)"),
    ...row.outcomes.filter((r) => !r.pass).map((r) => r.name + (r.missing ? " (missing)" : "")),
    ...row.decisions.filter((r) => !r.pass).map((r) => r.id + " (" + r.stage + ")"),
  ];
  return [
    (row.pass ? "PASS " : "FAIL ") + row.task_id + (repeat > 1 ? " #" + row.trial : ""),
    ...failed,
  ].join(" · ");
}
export async function main(argv: string[]) {
  const sep = argv.indexOf("--");
  const command = sep < 0 ? [] : argv.slice(sep + 1);
  const {
    positionals: [action, ref, ...extra],
    values: o,
  } = parseArgs({
    args: sep < 0 ? argv : argv.slice(0, sep),
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      json: { type: "boolean" },
      example: { type: "boolean" },
      live: { type: "boolean" },
      smoke: { type: "boolean" },
      holdout: { type: "boolean" },
      recorded: { type: "boolean" },
      save: { type: "string" },
      against: { type: "string" },
      flip: { type: "boolean" },
      "no-record": { type: "boolean" },
      "verify-tasks": { type: "string" },
      "max-calls": { type: "string" },
      repeat: { type: "string" },
      evaluator: { type: "string" },
      "timeout-ms": { type: "string" },
      "allow-model-change": { type: "boolean" },
      "max-increase": { type: "string", multiple: true },
      out: { type: "string" },
      model: { type: "string" },
      step: { type: "string" },
      agent: { type: "string" },
      port: { type: "string" },
      id: { type: "string" },
      message: { type: "string", short: "m" },
      "must-call": { type: "string" },
      before: { type: "string" },
      args: { type: "string" },
      forbid: { type: "string" },
      contains: { type: "string" },
      rubric: { type: "string", multiple: true },
    },
  });
  if (o.help || !action || action === "help") {
    console.log(help);
    return 0;
  }
  const checks = ["message", "must-call", "args", "before", "forbid", "contains", "rubric", "max-calls"];
  const comparison = ["allow-model-change", "max-increase"];
  const allowed: Record<string, string[]> = {
    init: ["example"],
    doctor: ["live"],
    proxy: ["agent", "port", "no-record", "max-calls"],
    trace: [],
    probe: [],
    apply: [],
    flag: [...checks, "agent", "step", "id", "holdout"],
    calibrate: [...checks, "flip"],
    run: ["timeout-ms", "evaluator", "repeat", "out", "model"],
    compare: comparison,
    audit: ["evaluator", "save", "holdout", "message", "against", ...(o.against ? comparison : [])],
    test: ["repeat", "recorded", "smoke", "max-calls", "out"],
    heal: [
      "max-calls",
      "recorded",
      "verify-tasks",
      ...(o["verify-tasks"] ? ["timeout-ms", "evaluator"] : []),
    ],
  };
  if (!Object.hasOwn(allowed, action)) throw new Error("Unknown command. Use healer --help.");
  if (
    Object.keys(o).some((key) => key !== "json" && !allowed[action].includes(key)) ||
    extra.length !== (action === "compare" ? 1 : 0) ||
    (o.against !== undefined && (!o.against || o.save !== undefined)) ||
    (action === "audit" && (o.holdout || o.message !== undefined) && !o.save) ||
    (sep >= 0 && !["proxy", "run"].includes(action) && !o["verify-tasks"]) ||
    (o["verify-tasks"] !== undefined && (!ref || !o["verify-tasks"] || !command[0])) ||
    (ref !== undefined && ["init", "apply", "proxy", "doctor"].includes(action))
  )
    throw new Error("Unexpected argument. Use healer --help.");
  if (action === "doctor") {
    const start = Date.now();
    const data = doctor(!!o.live);
    const stats = { calls: 0, tokens: 0, elapsed_ms: Date.now() - start };
    if (o.json) console.log(JSON.stringify({ version, data, stats }, null, 2));
    else
      for (const { name, status, detail } of data)
        console.log(status.toUpperCase() + " · " + name + " · " + detail);
    return data.some((c) => c.status === "error") ? 2 : 0;
  }
  if (action === "compare") {
    if (!ref || !extra[0]) throw new Error("Use healer compare baseline.json candidate.json");
    const report = compareExperiments(
      readRows(ref),
      readRows(extra[0]),
      comparisonOptions(o["allow-model-change"], o["max-increase"]),
    );
    const root = process.cwd();
    if (o.json)
      console.log(JSON.stringify(report, (_, v) => (typeof v === "string" ? clean(v, root) : v), 2));
    else {
      const { baseline, candidate } = report;
      if (report.models.every(Boolean)) console.log(clean("Models · " + report.models.join(" → "), root));
      console.log(
        baseline.trials.passed +
          "/" +
          baseline.trials.total +
          " → " +
          candidate.trials.passed +
          "/" +
          candidate.trials.total +
          " trials passed",
      );
      for (const kind of ["improved", "regressed"] as const)
        for (const [name, ids] of Object.entries(report[kind]))
          if (ids.length) console.log(clean(name + " " + kind + " · " + ids.join(", "), root));
      for (const line of usageLines(report)) console.log(line);
      console.log(report.failed ? "Regression detected." : "No regressions.");
    }
    return report.failed ? 1 : 0;
  }
  if (action === "run") {
    if (!ref || !command.length) throw new Error("Use healer run tasks.jsonl -- <command>");
    const workspace = readRules();
    const save = outputFile(o.out);
    const report = await runTasks(workspace, readRows(ref), command, {
      repeat: positive(o.repeat, 1),
      model: o.model,
      evaluatorHash: o.evaluator ? digest(readFileSync(o.evaluator, "utf8")) : undefined,
      timeout: positive(o["timeout-ms"]),
      evaluators: await loadEvaluators(o.evaluator),
    });
    save?.(report);
    if (o.json) console.log(JSON.stringify(report, null, 2));
    else {
      for (const row of report.data) console.log(clean(trialLine(row, report.repeat), workspace.root));
      console.log(status(report.data) + " trials passed");
      for (const line of summaryLines(report.summary)) console.log(clean(line, workspace.root));
    }
    return report.failed ? 1 : 0;
  }
  if (action === "probe") {
    if (!ref || Object.keys(o).some((key) => key !== "json"))
      throw new Error("Use healer probe <checkpoints.json> [--json]");
    const workspace = readRules();
    const start = Date.now();
    const { data, summary } = probe(workspace, readRows(ref));
    const { decisions, skipped, unchanged, contract, format, review } = summary;
    if (o.json) {
      const stats = { calls: 0, tokens: 0, elapsed_ms: Date.now() - start };
      console.log(JSON.stringify(scrub({ data, summary, stats }, workspace.root), null, 2));
    } else {
      console.log(
        `${decisions} decision${decisions === 1 ? "" : "s"} · ${skipped.length} already failing or skipped · ${unchanged.length} without variants`,
      );
      console.log(
        `${contract.rejected}/${contract.total} explicit violations rejected · ${format.accepted}/${format.total} formatting changes accepted`,
      );
      console.log(
        `${review.accepted}/${review.total} review variants accepted. Verify against independent task evidence.`,
      );
      for (const { id, change, pass, kind } of data) {
        if (kind === "format" ? !pass : pass)
          console.log(clean(`${id} · ${change} · ${pass ? "accepted" : "rejected"}`, workspace.root));
      }
    }
    return 0;
  }
  if (action === "audit") {
    if (!ref) throw new Error("Use healer audit <checkpoints.json>");
    const start = Date.now();
    const store = o.save !== undefined ? new Store() : undefined;
    try {
      const workspace = store ?? readRules();
      const report = await audit(workspace, undefined, readRows(ref), {
        save: o.save,
        message: o.message,
        holdout: o.holdout,
        against: o.against && readRows(o.against),
        compare: comparisonOptions(o["allow-model-change"], o["max-increase"]),
        evaluators: await loadEvaluators(o.evaluator),
      });
      if (o.json) {
        const { results, outcomes, summary, comparison } = report;
        const stats = { backend: "offline", calls: 0, tokens: 0, elapsed_ms: Date.now() - start };
        console.log(
          JSON.stringify(
            scrub({ data: results, outcomes, summary, comparison, stats }, workspace.root),
            null,
            2,
          ),
        );
      } else {
        for (const line of auditLines(report)) console.log(clean(line, workspace.root));
        if (o.save) console.log(clean("Saved .eval/cases/" + o.save + ".yaml", workspace.root));
      }
      return report.failed ? 1 : 0;
    } finally {
      store?.close();
    }
  }
  const store = new Store();
  try {
    const model = inference(store.config, positive(o["max-calls"], store.config.max_calls));
    const label =
      model.backend === "codex"
        ? model.modelName + " / " + store.config.effort
        : model.backend === "offline"
          ? "offline"
          : "openai · " + (model.modelName || "model not set");
    const start = Date.now();
    const print = (data: unknown, lines: string[], details?: object) => {
      const stats = {
        backend: model.backend,
        model: model.modelName,
        effort: model.backend === "codex" ? store.config.effort : undefined,
        calls: model.calls,
        tokens: model.tokens,
        elapsed_ms: Date.now() - start,
      };
      if (o.json) console.log(JSON.stringify(scrub({ data, stats, ...details }, store.root), null, 2));
      else {
        for (const line of lines) console.log(clean(line, store.root));
        if (stats.calls)
          console.log(
            clean(label, store.root) +
              " · " +
              stats.calls +
              " calls · " +
              (stats.elapsed_ms / 1000).toFixed(1) +
              "s",
          );
      }
    };
    if (
      model.backend !== "codex" &&
      (action === "proxy" || action === "heal" || (action === "test" && !o.recorded))
    )
      model.ready();
    if (action === "init") {
      const lines = ["Ready · .eval/config.yaml · " + label];
      const { model: codexModel, effort, ...settings } = store.config;
      const config = model.backend === "codex" ? store.config : settings;
      if (o.example) {
        const path = ".eval/example.json";
        const file = store.path(path);
        let created = true;
        try {
          const source = new URL("../examples/quickstart.json", import.meta.url);
          writeFileSync(file, readFileSync(source), { flag: "wx", mode: 0o600 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !statSync(file).isFile()) throw error;
          created = false;
        }
        lines.push(
          (created ? "Created " : "Kept existing ") + path,
          "healer audit " + path,
          "healer probe " + path,
        );
        print(config, lines, { example: { path, created } });
      } else {
        print(config, [...lines, "Try the offline example with healer init --example"]);
      }
      return 0;
    }
    if (action === "proxy") {
      if (command.length === 0 && sep >= 0) throw new Error("Missing agent command after --");
      if (command.length === 0 && o["no-record"])
        throw new Error("--no-record requires an instrumented command");
      return await proxy(
        store,
        model,
        command,
        id.parse(o.agent || "main"),
        positive(o.port, 0),
        !o["no-record"],
      );
    }
    if (action === "trace") {
      const spans = store.trace(ref);
      let step = 0;
      const lines = spans.map(
        (s) =>
          (s.kind === "llm" ? "#" + ++step : "  ") +
          " " +
          s.agent_id +
          " · " +
          s.source +
          " · " +
          s.kind +
          " " +
          (s.recording_error
            ? "incomplete recording"
            : s.error
              ? "failed"
              : s.response?.calls.map((t) => t.name).join(", ") || s.name || "reply") +
          " · " +
          s.span_id,
      );
      print(spans, ["Trace " + spans[0].trace_id, ...lines]);
      return 0;
    }
    if (action === "flag" || action === "calibrate") {
      if (!o.message?.trim()) throw new Error("Describe the behavior with -m");
      const options = {
        id: o.id,
        holdout: o.holdout,
        step: positive(o.step),
        agent: o.agent,
        must: o["must-call"],
        args: o.args,
        before: o.before,
        forbid: o.forbid,
        contains: o.contains,
        rubric: o.rubric,
      };
      const existing = action === "calibrate" && store.cases().find((c) => c.id === ref);
      if (action === "calibrate" && (!o.flip || !existing))
        throw new Error('Use calibrate <case_id> --flip -m "correction"');
      const c = existing
        ? await calibrate(store, model, existing, o.message, options)
        : await flag(store, model, ref || "last", o.message, options);
      print(c, [
        ".eval/cases/" + c.id + ".yaml · " + c.agent_id + " · step " + c.source.step,
        JSON.stringify(c.checks),
        ...([...(c.checks.must_call ?? []), c.checks.must_call_before].some(
          (t) => typeof t === "object" && t?.args_match,
        )
          ? ["Review args_match: substring only. Use args for exact typed fields."]
          : []),
      ]);
      return 0;
    }
    if (action === "test") {
      const repeat = positive(o.repeat, 1)!;
      const { results, summary, pass } = await runSuite(store, model, ref, {
        repeat,
        smoke: o.smoke,
        recorded: o.recorded,
        out: o.out,
      });
      print(
        results,
        [
          ...results.map(resultLine),
          results.every((r) => r.scope === "recorded-trace")
            ? "Recorded trace checked. Business outcome not verified."
            : "Decision checks only or incomplete trace. Full task not verified.",
          status(results) +
            " passed" +
            (repeat > 1 ? " · pass^" + repeat + " " + (pass ? "PASS" : "FAIL") : ""),
          ...summaryLines(summary),
        ],
        { summary },
      );
      return pass ? 0 : 1;
    }
    if (action === "heal") {
      const verify = o["verify-tasks"]
        ? {
            tasks: o["verify-tasks"],
            command,
            evaluator: o.evaluator,
            timeout: positive(o["timeout-ms"]),
          }
        : undefined;
      const report = await heal(store, model, ref, o.recorded, verify);
      const lines = ["Baseline " + status(report.baseline), ...report.baseline.map(resultLine)];
      lines.push(
        "Minimum calls for one repair: " +
          report.budget.minimum +
          " (controls: " +
          report.budget.controls +
          "). Additional rubric cases: " +
          report.budget.rubric_cases +
          ". A retry needs at least " +
          report.budget.retry_minimum +
          " more calls.",
      );
      if (!report.verification) lines.push("Scope: one model decision. Task outcome not verified.");
      if (report.reproduction) lines.push("Live control " + resultLine(report.reproduction));
      for (const a of report.attempts) {
        lines.push("[" + a.route + "] " + a.reason);
        if (a.error) lines.push(a.error);
        if (a.trials.length) lines.push("pass^3 " + status(a.trials));
        for (const trial of a.trials) if (!trial.pass) lines.push(resultLine(trial));
        if (a.regressions.length) lines.push("Regressions: " + a.regressions.join(", "));
      }
      if (report.holdout) {
        lines.push(
          "Holdout " + status(report.holdout),
          ...report.holdout.filter((r) => !r.pass).map(resultLine),
        );
      }
      if (report.verification) {
        const { target, loaded, trials, calls } = report.verification;
        lines.push(
          (loaded ? "PASS " : "FAIL ") + target + " · " + (loaded ? "patch observed" : "patch not observed"),
          ...trials.map((row) => trialLine(row)),
          status(trials) + " verification tasks passed · " + calls + " gateway calls",
        );
      }
      if (report.diff && report.after) {
        const count = report.protected.length;
        lines.push(
          process.stdout.isTTY
            ? report.diff
                .split("\n")
                .map((l) =>
                  /^[+-]/.test(l) ? "\x1b[" + (l[0] === "+" ? "32" : "31") + "m" + l + "\x1b[0m" : l,
                )
                .join("\n")
            : report.diff,
        );
        lines.push(
          status(report.baseline) +
            " → " +
            status(report.after) +
            " · " +
            (count ? "0 regressions / " + count + " previously passing" : "no passing history") +
            " · run healer apply",
          report.remaining.length
            ? "Still failing: " + report.remaining.join(", ")
            : "All decision checks passed.",
        );
      } else
        lines.push(report.status === "no-failure" ? "No target failure reproduced." : "No verified patch.");
      print(report, lines);
      return report.status === "verified" || (!verify && report.status === "no-failure") ? 0 : 1;
    }
    const applied = apply(store, model);
    print(applied, ["Applied " + applied.file + " for " + applied.target]);
    return 0;
  } finally {
    store.close();
  }
}
