// Re-evaluate real, archived decisions. Offline means no fresh model or semantic verdict.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../dist/store.js";
import { prepare } from "../dist/assets.js";
import { judge } from "../dist/judge.js";

const proof = JSON.parse(readFileSync(new URL("../docs/verification-v0.1.1.json", import.meta.url), "utf8"));
const root = mkdtempSync(join(tmpdir(), "healer-demo-"));
cpSync(fileURLToPath(new URL("./verified/", import.meta.url)), root, {
  recursive: true,
  filter: (f) => !f.includes("local.db"),
});
const store = new Store(root);
try {
  const cases = store.cases();
  async function review(record) {
    const id = record.id === "delivery-natural" ? "delivery" : record.id;
    const c = cases.find((c) => c.id === id);
    assert.ok(c, record.id);
    const archive = {
      async query(_, data) {
        assert.deepEqual(
          data.questions,
          record.evidence.map((e) => e.question),
        );
        return { value: { answers: record.evidence } };
      },
    };
    const r = await judge(
      store,
      archive,
      c,
      prepare(store, c.agent_id, c.request),
      record.decision,
      record.span_id,
      true,
    );
    assert.equal(r.pass, record.pass, record.id);
    return r.pass;
  }
  console.log("离线复核 · 使用已录制的决策和语义裁判证据 · 本次模型调用 0\n");
  for (const [name, run] of Object.entries({ ...proof.repairs, delivery: proof.delivery_followup })) {
    const report = run.heal.data;
    const trial = report.attempts.at(-1);
    const original = report.baseline.find((r) => r.id === report.target);
    assert.equal(await review(original), false);
    assert.equal(await review(report.reproduction), false);
    assert.equal(new Set(trial.trials.map((r) => r.span_id)).size, 3);
    for (const record of trial.trials) assert.equal(await review(record), true);
    const history = report.protected;
    for (const id of history) {
      const previous = report.baseline.find((r) => r.id === id);
      if (previous.pass) assert.ok(await review(previous));
      assert.ok(await review(report.after.find((r) => r.id === id)));
    }
    console.log(
      name + " · " + trial.route + " · 失败 → 3/3 通过 · 历史通过 " + history.length + "/" + history.length,
    );
    const before = proof.other_runs[run.before ?? "support-delivery2"];
    const after = proof.other_runs[run.after] ?? proof.final_scenarios[run.after ?? "support-delivery3"];
    console.log("  修复前  " + before.result);
    console.log("  修复后  " + after.result + "\n");
  }
  const first = proof.prior_replay.data;
  for (const record of first) await review(record);
  console.log(
    "初次合并 " +
      first.filter((r) => r.pass).length +
      "/" +
      first.length +
      "。人工补充 Pi 工具说明，禁止同轮并行读取默认配置。",
  );
  for (const record of proof.manual_adjustment.target_replay.data) assert.ok(await review(record));
  const suite = proof.clean_workspace_replay.data;
  assert.deepEqual(suite.map((r) => r.id).sort(), cases.map((c) => c.id).sort());
  for (const record of suite) assert.ok(await review(record));
  console.log(
    "合并用例 " +
      suite.length +
      "/" +
      cases.length +
      " 通过。使用 HEALER_BACKEND=codex pnpm run replay:live 可重新调用 Codex。",
  );
} finally {
  store.close();
  rmSync(root, { recursive: true, force: true });
}
