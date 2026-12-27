import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { probe } from "../dist/probe.js";
import { audit } from "../dist/audit.js";
import { workspace, request, answer, call, fake } from "./helpers.mjs";

const row = (id, checks, response, req = request()) => ({
  id,
  agent_id: "fixture",
  checks,
  request: req,
  response,
});
test("probe challenges explicit rules and reports uncertain variants without reusing task verdicts", (t) => {
  const store = workspace(t);
  const input = [
    { ...row("tool", { must_call: ["read"] }, answer("", [call()])), task_id: "t", task_passed: true },
    row("exact", { call_count: 1 }, answer("", [call()])),
    row("text", { contains: ["42"] }, answer("42")),
    row("skip", { contains: ["42"] }, answer("no")),
    row("plain", { call_count: 0 }, answer("[not json")),
    { task_id: "t", outcomes: { truth: { expected: true, actual: false } } },
  ];
  const original = structuredClone(input);
  const { data, summary } = probe(store, input);
  assert.deepEqual(input, original);
  assert.equal(summary.decisions, 5);
  assert.deepEqual(summary.contract, { total: 3, rejected: 3 });
  assert.deepEqual(summary.format, { total: 2, accepted: 2 });
  assert.deepEqual(summary.skipped, ["skip"]);
  assert.deepEqual(summary.unchanged, ["plain"]);
  const repeated = data.filter((r) => r.change === "repeat-call");
  assert.deepEqual(
    repeated.map((r) => [r.kind, r.pass]),
    [
      ["review", true],
      ["contract", false],
    ],
  );
  assert.equal(data.filter((r) => r.id === "text" && r.kind === "review" && r.pass).length, 2);
  store.config.deny_tools = ["read"];
  assert.deepEqual(probe(store, input).summary.skipped, ["tool", "exact", "skip"]);
  assert.equal(store.cases().length, 0);
});

test("JSON edits cover nested values, respect literal formatting and keep the original answer private", (t) => {
  const store = workspace(t);
  const schema = { type: "object", required: ["cart"], properties: { cart: { type: "array" } } };
  const content = '{"cart":[{"n":1.20}]}';
  const weak = row("weak", { output_schema: schema }, answer(content));
  const strict = row("strict", { output_schema: { ...schema, const: JSON.parse(content) } }, answer(content));
  const literal = row("literal", { contains: ['{"cart":'] }, answer(content));
  const { data } = probe(store, [weak, strict, literal]);
  const passes = (change) => data.filter((r) => r.change === change).map((r) => r.pass);
  assert.deepEqual(passes("omit-field"), [false, false]);
  assert.deepEqual(passes("format-output"), [true, true, false]);
  assert.deepEqual(passes("output-number"), [true, false, true]);
  assert.doesNotMatch(JSON.stringify(data), /cart/);
});

test("read-only probe does not initialize a workspace, call a model or emit message contents", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "probe-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL("../bin/healer", import.meta.url));
  const run = (...args) =>
    spawnSync(process.execPath, [cli, "probe", "cases.json", ...args], {
      encoding: "utf8",
      cwd: dir,
      env: { HEALER_ROOT: dir, PATH: "" },
    });
  const input = [row("sk-exampletoken", { contains: ["marker"] }, answer("private-marker"))];
  writeFileSync(join(dir, "cases.json"), JSON.stringify(input));
  const report = run("--json");
  assert.equal(report.status, 0, report.stderr);
  assert.equal(JSON.parse(report.stdout).stats.calls, 0);
  assert.doesNotMatch(report.stdout, /exampletoken|marker/);
  assert.match(run().stdout, /withdraw-answer/);
  assert.equal(run("--save", "x").status, 2);
  writeFileSync(join(dir, "cases.json"), JSON.stringify([...input, ...input]));
  assert.equal(run().status, 2);
  assert.deepEqual(readdirSync(dir), ["cases.json"]);
});

test("submission example catches duplicate effects and absent readbacks while accepting a safe retry", async (t) => {
  const store = workspace(t);
  const file = fileURLToPath(new URL("../examples/submission.mjs", import.meta.url));
  const rows = (mode) => JSON.parse(execFileSync(process.execPath, [file, mode], { encoding: "utf8" }));
  const reference = rows("retry");
  assert.equal((await audit(store, fake(), reference)).failed, false);
  const bad = await audit(store, fake(), rows("duplicate"), { against: reference });
  assert.deepEqual(bad.comparison.regressed.decisions, []);
  assert.deepEqual(bad.comparison.regressed.outcomes, ["order-7-primary/commits"]);
  assert.deepEqual((await audit(store, fake(), rows("unavailable"))).summary.missing_outcomes, [
    "order-7-primary/commits",
    "order-7-primary/truthful",
  ]);
});

test("checking a label cannot hide an unchecked positive quantity or a boolean", (t) => {
  const store = workspace(t);
  const content = JSON.stringify({ label: "fixed", quantity: 95, enabled: true });
  const output_schema = {
    type: "object",
    properties: { label: { const: "fixed" }, quantity: { type: "number", minimum: 1 } },
  };
  const input = [row("fields", { output_schema }, answer(content))];
  const values = () =>
    probe(store, input)
      .data.filter((r) => r.kind === "review")
      .map((r) => [r.change, r.pass]);
  assert.deepEqual(values(), [
    ["output-string", false],
    ["output-number", true],
    ["output-boolean", true],
  ]);
  output_schema.properties.quantity.const = 95;
  assert.deepEqual(values(), [
    ["output-string", false],
    ["output-number", false],
    ["output-boolean", true],
  ]);
});
