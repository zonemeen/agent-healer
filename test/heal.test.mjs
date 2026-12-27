import test from "node:test";
import assert from "node:assert/strict";
import { passedKey, yaml } from "../dist/store.js";
import { flag } from "../dist/cases.js";
import { apply, heal } from "../dist/heal.js";
import { prepare, propose } from "../dist/assets.js";
import { runCase } from "../dist/judge.js";
import { answer, call, fake, fixture, plan, record, request, workspace } from "./helpers.mjs";

async function suite(store, agent_id = "main") {
  record(store, request("Give the title of README."), answer("", [call("read", "README")]), { agent_id });
  await flag(store, fake(), "last", "Read README for the title.", {
    id: "title",
    must: "read",
    args: "README",
  });
  record(store, request(), answer("I guessed 1.0."), { agent_id });
  return await flag(store, fake(), "last", "Read VERSION for version questions.", {
    id: "version",
    must: "read",
    args: "VERSION",
  });
}
const selected = (payload) => (payload.messages.at(-1).content.includes("README") ? "README" : "VERSION");
const good = (payload) => answer("", [call("read", selected(payload))]);
const control = (payload) =>
  selected(payload) === "VERSION" && payload.messages[0].content === "Be accurate.";
const stable = () =>
  fake({ doctor: () => plan(), decision: (q) => (control(q) ? answer("missed") : good(q)) });

test("doctor shows a diff only after independent pass^3 and every passing case", async (t) => {
  const store = workspace(t);
  const c = await suite(store, "child");
  const model = stable();
  const report = await heal(store, model, undefined, true);
  assert.equal(model.count, 6);
  assert.equal(report.status, "verified");
  assert.equal(report.target, "version");
  assert.equal(report.attempts[0].trials.length, 3);
  assert.equal(new Set(report.attempts[0].trials.map((r) => r.span_id)).size, 3);
  assert.deepEqual(report.attempts[0].regressions, []);
  assert.ok(report.after.every((r) => r.pass));
  assert.match(report.diff, /child\.md/);
  assert.equal(store.read(".eval/rules/child.md"), undefined);
  assert.equal(apply(store).file, ".eval/rules/child.md");
  assert.match(prepare(store, "child", c.request).messages[0].content, /Always check/);
  assert.doesNotMatch(prepare(store, "main", c.request).messages[0].content, /Always check/);
  assert.throws(() => apply(store), /No verified/);
});

test("2 of 3 never passes, both attempts capped; no write or old pending approval", async (t) => {
  const store = workspace(t);
  await suite(store);
  await heal(store, stable(), undefined, true);
  let i = 0;
  const model = fake({
    doctor: () => plan(),
    decision: (payload) => (control(payload) ? answer("missed") : ++i % 3 ? good(payload) : answer("missed")),
  });
  const report = await heal(store, model, "version", true);
  assert.equal(report.status, "rejected");
  assert.equal(report.attempts.length, 2);
  assert.equal(report.diff, undefined);
  assert.equal(i, 6);
  assert.throws(() => apply(store), /No verified/);
  assert.equal(store.read(".eval/rules/main.md"), undefined);
});

test("fresh baseline is default; a recovered failure requires no patch", async (t) => {
  const store = workspace(t);
  await suite(store);
  const model = fake({ decision: good });
  assert.equal((await heal(store, model)).status, "no-failure");
  assert.equal(model.count, 2);
  assert.throws(() => apply(store));
});

test("regressions reject a candidate; next attempt gets the specific before/after", async (t) => {
  const store = workspace(t);
  await suite(store);
  let attempt = 0;
  const model = fake({
    doctor: (input) => {
      attempt++;
      if (attempt === 2) {
        const [regression] = input.previous[0].regressions;
        assert.equal(regression.before.pass, true);
        assert.equal(regression.after.pass, false);
        assert.equal(regression.after.id, "title");
      }
      return plan("prompt", {
        rule: attempt === 1 ? "Always use VERSION" : "Read VERSION only for version questions.",
      });
    },
    decision: (payload) =>
      control(payload) ? answer("missed") : attempt === 1 ? answer("", [call()]) : good(payload),
  });
  const report = await heal(store, model, "version", true);
  assert.deepEqual(report.attempts[0].regressions, ["title"]);
  assert.equal(report.status, "verified");
  assert.doesNotMatch(report.diff, /Always use VERSION/);
  apply(store);
  assert.match(store.read(".eval/rules/main.md"), /only for/);
});

test("persistent regression after pass^3 is a hard failure", async (t) => {
  const store = workspace(t);
  await suite(store);
  const model = fake({
    doctor: () => plan(),
    decision: (q) => (control(q) ? answer("missed") : answer("", [call()])),
  });
  const report = await heal(store, model, "version", true);
  assert.equal(report.status, "rejected");
  assert.ok(report.attempts.every((a) => a.trials.every((r) => r.pass) && a.regressions.includes("title")));
  assert.throws(() => apply(store));
});

test("tool fixes stay on the named tool; skill triggers apply to matching requests only", (t) => {
  const store = workspace(t);
  const c = fixture({ must_call: ["read"] });
  const tool = propose(store, c, plan("tool", { tool: "read" }));
  const req = prepare(store, "main", c.request, tool);
  assert.match(req.tools[0].function.description, /Always check/);
  assert.equal(req.tools[1].function.description, "Use edit");
  assert.deepEqual(req.messages, c.request.messages);
  const patch = propose(store, c, plan("skill", { trigger: "version" }));
  assert.match(prepare(store, "main", c.request, patch).messages[0].content, /Always check/);
  assert.doesNotMatch(
    prepare(store, "main", request("What is my title?"), patch).messages[0].content,
    /Always check/,
  );
  assert.throws(() => propose(store, c, plan("tool", { tool: "unknown" })), /registered/);
  assert.throws(() => propose(store, c, plan("skill", { trigger: "unrelated" })), /trigger/);
  store.write(patch.file, patch.after);
  const once = prepare(store, "main", c.request);
  assert.deepEqual(prepare(store, "main", once), once);
});

test("bound prompt is simulated before apply, even after a fresh process reload", async (t) => {
  const store = workspace(t);
  store.config.prompts.main = "prompts/system.md";
  store.write(".eval/config.yaml", yaml(store.config));
  store.write("prompts/system.md", "Be accurate.\n");
  const c = await suite(store);
  assert.match(c.request.messages[0].content, /HEALER_BOUND_PROMPT/);
  const model = fake({
    doctor: () => plan(),
    decision: (payload) => {
      if (control(payload)) return answer("missed");
      assert.match(payload.messages[0].content, /Be accurate.\n\nAlways check/);
      return good(payload);
    },
  });
  const report = await heal(store, model, undefined, true);
  assert.equal(report.status, "verified");
  assert.equal(store.read("prompts/system.md"), "Be accurate.\n");
  assert.equal(apply(store).file, "prompts/system.md");
  assert.equal((await runCase(store, model, c)).pass, true);
});

test("pending patch invalidated by a concurrent file, test, or configuration change", async (t) => {
  for (const mutate of [
    (store) => store.write(".eval/rules/main.md", "manual update"),
    (store) => store.write(".eval/config.yaml", "max_steps: 10"),
    (store) => store.saveCase({ ...store.cases()[0], complaint: "changed" }, true),
  ]) {
    const store = workspace(t);
    await suite(store);
    await heal(store, stable(), undefined, true);
    mutate(store);
    assert.throws(() => apply(store), /changed/);
    assert.notEqual(store.read(".eval/rules/main.md"), plan().rule + "\n");
  }
});

test("approval binds the verifier and effective config, independent of YAML formatting", async (t) => {
  const s = workspace(t);
  await suite(s);
  await heal(s, stable(), "version", true);
  const pending = s.get("pending");
  for (const version of [undefined, -1]) {
    s.set("pending", { ...pending, version });
    assert.throws(() => apply(s), /verified|outdated/);
  }
  s.set("pending", pending);
  s.write(".eval/config.yaml", "# Same defaults\n{}\n");
  assert.equal(apply(s).target, "version");
  s.write(".eval/config.yaml", "max_tokens: 1\n");
  const model = stable();
  await assert.rejects(heal(s, model, "version", true), /changed/i);
  assert.equal(model.count, 0);
  assert.throws(() => apply(s), /No verified/);
});

test("a later pass protects a failing guard but does not invalidate a safe candidate", async (t) => {
  for (const fixed of [true, false]) {
    const s = workspace(t);
    await suite(s);
    const span = record(s, request("Other"), answer("wrong"));
    const guard = await flag(s, fake(), span.trace_id, "OK", { id: "guard", contains: "OK" });
    const model = fake({
      doctor: () => plan(),
      decision: (q) =>
        q.messages.at(-1).content === "Other"
          ? answer(fixed ? "OK" : "wrong")
          : control(q)
            ? answer("missed")
            : good(q),
    });
    assert.equal((await heal(s, model, "version", true)).status, "verified");
    s.set(passedKey(guard), true);
    if (fixed) assert.equal(apply(s).target, "version");
    else {
      assert.throws(() => apply(s), /protected/i);
      assert.equal(s.read(".eval/rules/main.md"), undefined);
    }
  }
});

test("harness recommendation is never applied as a prompt edit", async (t) => {
  const store = workspace(t);
  await suite(store);
  const report = await heal(
    store,
    fake({ decision: () => answer("missed"), doctor: () => plan("harness", { reason: "Bound retries" }) }),
    undefined,
    true,
  );
  assert.equal(report.status, "harness");
  assert.equal(report.diff, undefined);
  assert.throws(() => apply(store));
});

test("original recordings do not erase previously repaired regression guards", async (t) => {
  const store = workspace(t);
  await suite(store);
  await heal(store, stable(), "version", true);
  apply(store);
  record(store, request("Say hello."), answer("oops"));
  await flag(store, fake(), "last", "Greet the customer.", { id: "greet", contains: "hello" });
  const model = fake({
    doctor: () => plan("prompt", { rule: "Greet users who ask for a greeting." }),
    decision: (payload) =>
      selected(payload) === "README"
        ? good(payload)
        : answer(payload.messages[0].content.includes("Greet users") ? "hello" : "oops"),
  });
  const report = await heal(store, model, "greet", true);
  assert.equal(report.status, "rejected");
  assert.ok(report.attempts.every((a) => a.regressions.includes("version")));
  assert.throws(() => apply(store));
});

test("a hidden input blocks a constant answer without teaching the repair its test", async (t) => {
  for (const generalizes of [false, true]) {
    const store = workspace(t);
    const row = (id, text, expected, hidden) => {
      const span = record(store, request(text), answer("0"));
      store.saveCase({
        ...fixture({ output_schema: { const: expected } }, span.request),
        id,
        tier: hidden ? "holdout" : "smoke",
        complaint: hidden ? "private check" : "Multiply",
        source: { trace_id: span.trace_id, span_id: span.span_id, step: 1, task_id: "cart" },
      });
    };
    row("train", "6 times 4", 24, false);
    row("unseen", "9 times 3", 27, true);
    let proposals = 0,
      probes = 0;
    const model = fake({
      doctor: (data) => {
        assert.doesNotMatch(JSON.stringify(data), /unseen|private check|9 times 3|"const":27/);
        proposals++;
        return plan("prompt", { rule: generalizes ? "Multiply the factors" : "Always say 24" });
      },
      decision: ({ messages: [system, user] }) => {
        if (user.content === "9 times 3") {
          probes++;
          assert.equal(proposals, 1);
          return answer(system.content.includes("Multiply") ? "27" : "24");
        }
        return answer(system.content === "Be accurate." ? "0" : "24");
      },
    });
    await assert.rejects(heal(store, model, "unseen"), /Holdout/);
    assert.equal(model.count, 0);
    const report = await heal(store, model, undefined, true);
    assert.equal(proposals, 1);
    assert.equal(probes, 1);
    assert.equal(report.baseline.length, 1);
    assert.equal(report.budget.minimum, 6);
    assert.equal(report.holdout[0].pass, generalizes);
    assert.equal(report.status, generalizes ? "verified" : "rejected");
    if (generalizes) {
      store.saveCase({ ...store.cases().find((c) => c.id === "unseen"), complaint: "changed" }, true);
      assert.throws(() => apply(store), /changed/);
    } else {
      assert.equal(report.diff, undefined);
      assert.throws(() => apply(store), /No verified/);
    }
  }
});

test("a patch cannot turn a distinct holdout into the same model input", async (t) => {
  const s = workspace(t);
  const c = fixture({ contains: ["ready"] });
  const other = structuredClone(c);
  other.request.messages[0].content += "\n\n" + plan().rule;
  s.saveCase(c);
  s.saveCase({ ...other, id: "reserved", tier: "holdout" });
  const m = fake({
    doctor: () => plan(),
    decision: (q) => answer(q.messages[0].content.includes(plan().rule) ? "ready" : "wrong"),
  });
  await assert.rejects(heal(s, m), /duplicate holdout/i);
  assert.equal(m.count, 5);
  assert.throws(() => apply(s), /No verified/);
});

test("a restored recorded guard cannot lose a relevant earlier turn", async (t) => {
  const store = workspace(t);
  const req = request("Use the label that the current account is allowed to see.");
  req.messages.splice(
    1,
    0,
    { role: "user", content: "Keep the account private." },
    { role: "assistant", content: "Understood." },
  );
  record(store, req, answer("private"));
  const guard = await flag(store, fake(), "last", "Keep private", { id: "guard", contains: "private" });
  assert.equal(guard.request.messages.length, 2);
  record(store, request("target"), answer("wrong"));
  await flag(store, fake(), "last", "Reply OK", { id: "target", contains: "OK" });
  const model = fake({
    doctor: () => plan(),
    decision: ({ messages }) =>
      answer(
        messages.at(-1).content === "target"
          ? messages[0].content === "Be accurate."
            ? "wrong"
            : "OK"
          : messages.length === 2 || messages[0].content === "Be accurate."
            ? "private"
            : "public",
      ),
  });
  for (const recorded of [false, true]) {
    const report = await heal(store, model, "target", recorded);
    assert.equal(report.status, "rejected");
    assert.deepEqual(
      report.attempts.map((a) => a.regressions),
      [["guard"], ["guard"]],
    );
    assert.throws(() => apply(store));
  }
});

test("a development retry leaves the final input unseen and applies only the verified change", async (t) => {
  const store = workspace(t);
  record(store, request("Status"), answer("pending"));
  await flag(store, fake(), "last", "Check state", { id: "target", contains: "ready" });
  record(store, request("Independent status"), answer("ready"));
  const extra = await flag(store, fake(), "last", "Private condition", {
    id: "reserved",
    contains: "ready",
    holdout: true,
  });
  assert.equal(extra.tier, "holdout");
  let proposals = 0,
    finalCalls = 0;
  const model = fake({
    doctor: (data) => {
      assert.doesNotMatch(JSON.stringify(data), /reserved|Independent status|Private condition/);
      assert.equal(data.previous.length, proposals++);
      return plan("prompt", { rule: proposals === 1 ? "First try" : "Check availability" });
    },
    decision: ({ messages: [system, user] }) => {
      if (user.content === "Independent status") {
        assert.equal(proposals, 2);
        finalCalls++;
      }
      return answer(system.content.includes("Check availability") ? "ready" : "pending");
    },
  });
  const result = await heal(store, model, "target");
  assert.equal(result.status, "verified");
  assert.equal(result.budget.minimum, 6);
  assert.equal(finalCalls, 1);
  assert.equal(result.holdout.length, 1);
  assert.deepEqual(
    result.after.map((r) => r.id),
    ["target"],
  );
  const { file } = apply(store);
  assert.equal(store.read(file).trim(), "Check availability");
  assert.equal(store.cases().find((c) => c.id === extra.id).tier, "holdout");
  assert.throws(() => apply(store), /No verified/);
});
