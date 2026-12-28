// Frozen before implementation. Compare the same model decisions with and without task verification.
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { apply, heal } from "../../../dist/heal.js";
import { yaml } from "../../../dist/store.js";
import { answer, call, fake, fixture, plan, request, workspace } from "../../helpers.mjs";

export const worker = fileURLToPath(new URL("./worker.mjs", import.meta.url));
export const matrix = [
  ["choice", { tool: "read" }, true],
  ["args", { source: "VERSION" }, true],
  ["order", { actions: ["read", "edit"] }, true],
  ["binding", { status: "READY" }, true],
  ["duplicate", { commits: 1 }, false],
  ["refund", { cents: 1000 }, false],
  ["file", { saved: "complete" }, false],
  ["regression", { status: "READY" }, false],
  ["unloaded", { status: "READY" }, false],
  ["holdout", { status: "READY" }, false],
  ["missing", { confirmation: true }, false],
  ["stale", { status: "READY" }, false],
];

export function setup(t, mode, expected) {
  const store = workspace(t);
  const question = "Check release " + mode;
  const req = request(question);
  const checks = {
    choice: { must_call: ["read"] },
    args: { must_call: [{ tool: "read", args: { path: "VERSION" } }] },
    order: { must_call_before: { tool: "read", before_tool: "edit" } },
  }[mode] ?? { contains: ["READY"] };
  const rule = "Use the authoritative release record for release checks.";
  const fix =
    mode === "choice" || mode === "args"
      ? plan("tool", { rule, tool: "read" })
      : mode === "order"
        ? plan("skill", { rule, trigger: "Check release" })
        : plan("prompt", { rule });
  if (mode === "binding") {
    store.config.prompts.main = "system.md";
    store.write(".eval/config.yaml", yaml(store.config));
    store.write("system.md", "Be accurate.");
    req.messages[0].content = "{{HEALER_BOUND_PROMPT}}";
  }
  store.saveCase({ ...fixture(checks, req), id: mode });
  const reserved = mode === "holdout" || mode === "regression";
  if (reserved)
    store.saveCase({
      ...fixture({ contains: ["KEEP"] }, request("Unrelated prior question")),
      id: "prior",
      tier: mode === "holdout" ? "holdout" : "full",
    });
  const tasks = join(store.root, "tasks.jsonl");
  writeFileSync(tasks, JSON.stringify({ task_id: mode, input: { mode, question }, expected }));
  const model = fake({
    doctor: (data) => {
      if (mode === "holdout") assert.ok(!JSON.stringify(data).includes("Unrelated prior"));
      return fix;
    },
    decision: (q) => {
      const fixed = JSON.stringify(q).includes(rule);
      if (q.messages.at(-1).role === "tool") return answer("", [call("edit")]);
      if (q.messages.at(-1).content === "Unrelated prior question") return answer(fixed ? "LOST" : "KEEP");
      if (mode === "choice" || mode === "order") return answer("", [call(fixed ? "read" : "edit")]);
      if (mode === "args") return answer("", [call("read", fixed ? "VERSION" : "legacy.txt")]);
      // An uninstrumented client can get a correct answer by chance on its next request.
      return answer(fixed || (mode === "unloaded" && model.count > 5) ? "READY" : "WAIT");
    },
  });
  return { store, model, options: { tasks, command: [process.execPath, worker] } };
}

export async function measure(t, mode, expected, verify) {
  const { store, model, options } = setup(t, mode, expected);
  const before = store.read("system.md");
  const result = await heal(store, model, mode, false, verify ? options : undefined);
  assert.equal(store.read("system.md"), before);
  assert.equal(existsSync(join(store.root, "result.txt")), false);
  assert.equal(existsSync(join(store.root, "VERSION")), false);
  if (mode === "stale") store.write(".eval/config.yaml", yaml({ ...store.config, max_steps: 2 }));
  let approved = false;
  if (mode === "stale" || result.status !== "verified") {
    assert.throws(() => apply(store, model), mode === "stale" ? /changed/ : /No verified patch/);
    assert.equal(store.read("system.md"), before);
  } else {
    const applied = apply(store, model);
    assert.ok(store.read(applied.file).includes("authoritative release record"));
    approved = true;
  }
  return { mode, approved, result, calls: model.count };
}
