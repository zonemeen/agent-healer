import { readFileSync, statSync, writeFileSync } from "node:fs";
import { audit } from "./audit.js";
import { doctor } from "./doctor.js";
import { probe } from "./probe.js";
import { parseArgs } from "node:util";
import { Store, passedKey, readRules } from "./store.js";
import { id, type Result } from "./protocol.js";
import { requireCalls } from "./model.js";
import { checkReplay, inference } from "./backend.js";
import { proxy } from "./proxy.js";
import { flag, calibrate } from "./cases.js";
import { runCase } from "./judge.js";
import { heal, apply, batch } from "./heal.js";
import { clean, scrub } from "./privacy.js";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const help = `Agent Healer ${version}  ·  HEALER_BACKEND=offline | codex (default) | openai

healer doctor [--live]
healer init [--example]
healer proxy [--agent NAME] [--no-record] [--port N] -- <command> [args...]
healer trace [last|trace_id]
healer probe <checkpoints.json>
healer audit <checkpoints.json> [--against baseline.json | --save CHECKPOINT_ID -m "reason" [--holdout]]
healer flag [last|trace_id] -m "complaint" [--id NAME] [--step N] [--agent NAME] [--holdout]
healer test [case_id] [--recorded] [--smoke] [--repeat N]
healer heal [case_id] [--recorded]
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
      "max-calls": { type: "string" },
      repeat: { type: "string" },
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
  if (
    extra.length ||
    (o.example && action !== "init") ||
    (o.live && action !== "doctor") ||
    (o.save !== undefined && action !== "audit") ||
    (o.against !== undefined && (action !== "audit" || !o.against || o.save !== undefined)) ||
    (o.holdout && action !== "flag" && !(action === "audit" && o.save)) ||
    (command.length && action !== "proxy") ||
    (ref && ["init", "apply", "proxy"].includes(action))
  )
    throw new Error("Unexpected argument. Use healer --help.");
  if (action === "doctor") {
    if (ref || Object.keys(o).some((key) => key !== "json" && key !== "live"))
      throw new Error("Use healer doctor [--live] [--json]");
    const start = Date.now();
    const data = doctor(!!o.live);
    const stats = { calls: 0, tokens: 0, elapsed_ms: Date.now() - start };
    if (o.json) console.log(JSON.stringify({ version, data, stats }, null, 2));
    else
      for (const { name, status, detail } of data)
        console.log(status.toUpperCase() + " · " + name + " · " + detail);
    return data.some((c) => c.status === "error") ? 2 : 0;
  }
  const read = (filename: string) => JSON.parse(readFileSync(filename, "utf8"));
  if (action === "probe") {
    if (!ref || Object.keys(o).some((key) => key !== "json"))
      throw new Error("Use healer probe <checkpoints.json> [--json]");
    const workspace = readRules();
    const start = Date.now();
    const { data, summary } = probe(workspace, read(ref));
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
  if (!["init", "proxy", "trace", "audit", "flag", "test", "heal", "apply", "calibrate"].includes(action))
    throw new Error("Unknown command. Use healer --help.");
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
    if (action === "audit") {
      if (!ref) throw new Error("Use healer audit <checkpoints.json>");
      const { results, summary, comparison, failed } = await audit(store, model, read(ref), {
        save: o.save,
        message: o.message,
        holdout: o.holdout,
        against: o.against && read(o.against),
      });
      const problems = results.filter((r) => !r.pass || r.task_passed === false);
      const lines = problems.map(
        (r) =>
          r.id +
          (r.stage === "setup"
            ? " · setup FAIL · decision skipped"
            : r.pass
              ? " · decision PASS"
              : " · decision FAIL") +
          " · reported task " +
          (r.task_passed === undefined ? "unknown" : r.task_passed ? "PASS" : "FAIL") +
          (r.reasons.length ? " · " + r.reasons.join(" · ") : ""),
      );
      const missing = new Set(summary.missing_outcomes);
      for (const key of summary.failed_outcomes)
        lines.push(key + " · outcome FAIL" + (missing.has(key) ? " · missing" : ""));
      for (const [key, label] of [
        ["decisions", "decision checks"],
        ["outcomes", "outcome checks"],
        ["tasks", "tasks"],
      ] as const) {
        const current = summary[key],
          before = comparison?.baseline[key];
        const prefix = before ? `${before.passed}/${before.total} → ` : "";
        if (current.total || before?.total)
          lines.push(`${prefix}${current.passed}/${current.total} ${label} passed`);
      }
      const { decision_pass_task_fail: missed, decision_fail_task_pass: flagged } = summary.disagreements;
      if (missed.length) lines.push("Decision passed, task failed: " + missed.join(", "));
      if (flagged.length) lines.push("Decision failed, task passed: " + flagged.join(", "));
      if (comparison) {
        for (const kind of ["improved", "regressed"] as const)
          for (const [group, ids] of Object.entries(comparison[kind]))
            if (ids.length) {
              const label =
                group === "usage"
                  ? kind === "regressed"
                    ? "Usage not recorded"
                    : "Usage added"
                  : group + " " + kind;
              lines.push(label + ": " + ids.join(", "));
            }
        lines.push(failed ? "Regression detected." : "No regressions.");
      }
      if (o.save) lines.push("Saved .eval/cases/" + o.save + ".yaml");
      print(results, lines, { summary, comparison });
      return failed ? 1 : 0;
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
          (s.error ? "failed" : s.response?.calls.map((t) => t.name).join(", ") || s.name || "reply") +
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
      const cases = store.cases().filter((c) => (!ref || c.id === ref) && (!o.smoke || c.tier === "smoke"));
      if (!cases.length) throw new Error("No matching cases.");
      const repeat = positive(o.repeat, 1)!;
      if (repeat > 1 && o.recorded) throw new Error("Repeated trials require live inference.");
      if (!o.recorded) {
        checkReplay(model, cases);
        requireCalls(model, repeat * cases.length, "Decision replay");
      }
      const results = await batch(
        cases.flatMap((c) => Array.from({ length: repeat }, () => c)),
        (c) => runCase(store, model, c, { recorded: o.recorded, fresh: repeat > 1 }),
      );
      const pass = results.every((r) => r.pass);
      for (const c of cases)
        if (results.filter((r) => r.id === c.id).every((r) => r.pass)) store.set(passedKey(c), true);
      print(results, [
        ...results.map(resultLine),
        results.every((r) => r.scope === "recorded-trace")
          ? "Recorded trace checked. Business outcome not verified."
          : "Decision checks only or incomplete trace. Full task not verified.",
        status(results) +
          " passed" +
          (repeat > 1 ? " · pass^" + repeat + " " + (pass ? "PASS" : "FAIL") : ""),
      ]);
      return pass ? 0 : 1;
    }
    if (action === "heal") {
      const report = await heal(store, model, ref, o.recorded);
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
      lines.push("Scope: one model decision. Task outcome not verified.");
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
      return ["verified", "no-failure"].includes(report.status) ? 0 : 1;
    }
    const applied = apply(store, model);
    print(applied, ["Applied " + applied.file + " for " + applied.target]);
    return 0;
  } finally {
    store.close();
  }
}
