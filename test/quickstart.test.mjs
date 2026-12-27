import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../bin/healer", import.meta.url));
function setup(t) {
  const cwd = mkdtempSync(join(tmpdir(), "healer test "));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const run = (...args) =>
    spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8", env: { PATH: "" } });
  const json = (...args) => {
    const result = run(...args, "--json");
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.stats.calls, 0);
    return report;
  };
  return { cwd, run, json };
}

test("the packaged example works offline, teaches a missing value check and survives reinitialization", (t) => {
  const { cwd, run, json } = setup(t);
  const path = ".eval/example.json",
    file = join(cwd, path);
  assert.equal(run("test", "--example").status, 2);
  assert.equal(existsSync(join(cwd, ".eval")), false);
  assert.match(run("init").stdout, /init --example/);
  assert.equal(existsSync(file), false);
  assert.deepEqual(json("init", "--example").example, { path, created: true });
  assert.equal(json("audit", path).summary.decisions.passed, 1);
  const acceptsWrongNumber = () => json("probe", path).data.find((r) => r.change === "output-number").pass;
  assert.equal(acceptsWrongNumber(), true);
  const example = JSON.parse(readFileSync(file, "utf8"));
  example[0].checks.output_schema.properties.units.const = 27;
  writeFileSync(file, JSON.stringify(example));
  assert.deepEqual(json("init", "--example").example, { path, created: false });
  assert.equal(acceptsWrongNumber(), false);
  assert.equal(json("audit", path).summary.decisions.passed, 1);
  assert.equal(run("test", "--recorded").status, 2); // The example never becomes a regression case.
});

test("init refuses to write an example through a symlink", (t) => {
  const { cwd, run, json } = setup(t);
  json("init");
  const original = join(cwd, "original");
  writeFileSync(original, "keep");
  symlinkSync(original, join(cwd, ".eval/example.json"));
  assert.equal(run("init", "--example").status, 2);
  assert.equal(readFileSync(original, "utf8"), "keep");
});
