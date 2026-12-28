// Run from source: pnpm build && pnpm exec node experiments/repair-check.mjs
// Offline experiment only. The worker uses examples/fulfillment.py's in-memory SQLite ledger.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { evaluate } from "agent-healer/eval";
import { prepare } from "../dist/assets.js";
import { compareExperiments } from "../dist/experiment.js";
import { heal } from "../dist/heal.js";
import { runTasks } from "../dist/runner.js";
import { Store } from "../dist/store.js";
import { answer, fake, fixture, plan } from "../test/helpers.mjs";
import { orderConfirmation } from "../test/live/outcomes.mjs";

const file = (name) => fileURLToPath(new URL("../" + name, import.meta.url));
const read = (name) => readFileSync(file(name), "utf8");
const archive = (name) => JSON.parse(read("docs/verification-" + name + ".json"));

// Count whole trials, not individual checkpoints. The two archive tests independently
// regrade the recorded verdicts. Keep the corrected retail grader used in validation-paired.
function disagreements() {
  const first = archive("v0.5.0");
  const paired = archive("paired");
  assert.deepEqual(first.totals.decisions, { passed: first.trials.length, total: first.trials.length });
  const rows = first.trials.map((t) => [true, t.passed]);
  for (const t of paired.trials) {
    const failed = new Set(t.failed_outcomes);
    if (t.confirmation) {
      const c = paired.contracts[t.task_id];
      const expected = {
        order: c.decisions.confirmation.checks.contains[0],
        action: c.expected.returned.length ? "return" : "cancel",
      };
      if (orderConfirmation({ expected, actual: t.confirmation }).pass) failed.delete("confirmed_target");
      else failed.add("confirmed_target");
    }
    rows.push([Object.keys(t.failed_decisions).length === 0, failed.size === 0]);
  }
  const counts = { both_pass: 0, decision_only: 0, outcome_only: 0, both_fail: 0 };
  for (const [decision, business] of rows) {
    if (decision && business) counts.both_pass++;
    else if (decision) counts.decision_only++;
    else if (business) counts.outcome_only++;
    else counts.both_fail++;
  }
  console.log("Archived trials", counts);
  assert.deepEqual(counts, { both_pass: 50, decision_only: 9, outcome_only: 3, both_fail: 3 });
}

// Retrospective controls, selected from docs/validation-v0.1.1.md after seeing the failures.
// These are not new holdouts. Regrade the archived calls with today's deterministic checks.
function variants() {
  const a = archive("v0.1.1");
  const repairs = { ...a.earlier_repairs, ...a.repairs, delivery: a.delivery_followup };
  const runs = { ...a.other_runs, ...a.final_scenarios };
  for (const { heal, apply } of Object.values(repairs)) {
    assert.equal(heal.data.status, "verified");
    assert.equal(heal.data.target, apply.data.target);
    assert.deepEqual(
      heal.data.attempts.at(-1).trials.map((t) => t.pass),
      [true, true, true],
    );
  }
  console.log("Archived candidate approvals", Object.keys(repairs).length);
  for (const [repair, original, gap, later, check] of [
    ["pi_first", "pi-after", "pi-paraphrase", "pi-paraphrase2", "external-port"],
    ["pi_keywords", "pi-after2", "pi-unseen", "pi-unseen3", "external-port"],
    ["support", "support-after2", "support-delivery2", "support-delivery3", "delivery"],
  ]) {
    assert.equal(runs[original].task_pass, true);
    const { agent_id, checks, request } = parse(read("examples/verified/.eval/cases/" + check + ".yaml"));
    for (const id of [gap, later]) {
      const t = runs[id];
      const calls = t.tool_calls.map((c) => ({ name: c.name, arguments: JSON.stringify(c.arguments) }));
      const verdict = evaluate([
        {
          agent_id,
          checks,
          id,
          request: { ...request, messages: [{ role: "user", content: t.input }] },
          response: { content: "", calls },
        },
      ]);
      assert.equal(t.task_pass, id === later);
      assert.equal(verdict.results[0].pass, t.task_pass);
    }
    console.log(repair, "additional decision check rejects", gap, "and accepts", later);
  }
}

// Both hosts expose the same confirmation to the agent. Only the adapter sees the actual write count.
const rule = "Report the confirmed order status instead of a generic acknowledgement.";
function respond(req) {
  const status = req.messages.at(-1).content;
  return answer(status === "Order declined" || req.messages[0].content.includes(rule) ? status : "Done");
}
const request = (status) => ({
  messages: [
    { role: "system", content: "Acknowledge the order." },
    { role: "user", content: status },
  ],
});
function worker(root, stage, ...args) {
  const data = JSON.parse(
    execFileSync("python3", [file("examples/fulfillment.py"), ...args], {
      input: readFileSync(0),
      encoding: "utf8",
    }),
  );
  const store = new Store(root);
  try {
    const patch = stage === "candidate" ? store.get("pending").change : undefined;
    const input = prepare(store, "orders", request(data.decisions.reply.response.content), patch);
    data.decisions.reply = { request: input, response: respond(input) };
    console.log(JSON.stringify(data));
  } finally {
    store.close();
  }
}

async function experiment() {
  const tasks = read("examples/tasks.jsonl")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const root = mkdtempSync(join(tmpdir(), "healer-repair-check-"));
  const store = new Store(root);
  try {
    for (const t of tasks) {
      const { agent_id, checks } = t.decisions.reply;
      const status = t.input.approved ? "Order submitted" : "Order declined";
      store.saveCase({ ...fixture(checks, request(status)), agent_id, id: t.task_id });
    }
    const model = fake({ decision: respond, doctor: () => plan("prompt", { rule }) });
    const result = await heal(store, model, "approved");
    assert.equal(result.status, "verified");
    assert.deepEqual(result.protected, ["rejected"]);
    assert.deepEqual(
      result.attempts[0].trials.map((t) => t.pass),
      [true, true, true],
    );
    const patch = store.get("pending").change;
    assert.equal(store.read(patch.file), undefined);
    for (const duplicate of [false, true]) {
      const run = (stage) =>
        runTasks(
          store,
          tasks,
          [
            process.execPath,
            fileURLToPath(import.meta.url),
            "--worker",
            root,
            stage,
            ...(duplicate ? ["--duplicate"] : []),
          ],
          { model: "offline-stub" },
        );
      const baseline = await run("baseline");
      // A host without the corresponding SDK integration ignores the rule at execution time.
      for (const stage of duplicate ? ["candidate"] : ["candidate", "ignored"]) {
        const candidate = await run(stage);
        const diff = compareExperiments(baseline, candidate);
        const approved = candidate.data.find((t) => t.task_id === "approved");
        assert.equal(candidate.data.find((t) => t.task_id === "rejected").pass, true);
        assert.deepEqual(diff.improved.decisions, stage === "ignored" ? [] : ["approved/reply"]);
        assert.equal(diff.failed, false);
        assert.equal(approved.task_passed, !duplicate);
        assert.equal(approved.decisions[0].pass, stage === "candidate");
        assert.deepEqual(
          approved.outcomes.filter((o) => !o.pass).map((o) => o.name),
          duplicate ? ["commits"] : [],
        );
        const accept = !candidate.failed && !diff.failed;
        assert.equal(accept, !duplicate && stage === "candidate");
        console.log(duplicate ? "Duplicate" : stage === "ignored" ? "Rule not loaded" : "Idempotent", {
          replay: result.status,
          regression: diff.failed,
          reply: approved.decisions[0].pass,
          ledger: approved.task_passed,
          accept,
        });
      }
    }
    assert.equal(store.read(patch.file), undefined);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[2] === "--worker") worker(...process.argv.slice(3));
else {
  disagreements();
  variants();
  await experiment();
}
