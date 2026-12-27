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

test("doctor checks the workspace without creating it, and only requires Codex for --live", (t) => {
  const { cwd, run, json } = setup(t);
  const report = json("doctor");
  assert.equal(report.data.find((c) => c.name === "codex").status, "warn");
  assert.equal(run("doctor", "--live").status, 2);
  assert.equal(run("doctor", "--example").status, 2);
  assert.equal(run("init", "--live").status, 2);
  assert.equal(existsSync(join(cwd, ".eval")), false);
  json("init");
  writeFileSync(join(cwd, ".eval/config.yaml"), "max_calls: secret-config-data\n");
  const invalid = run("doctor", "--json");
  assert.equal(invalid.status, 2);
  assert.match(invalid.stdout, /config.yaml/);
  assert.doesNotMatch(invalid.stdout + invalid.stderr, /secret-config-data/);
});

test("doctor checks ChatGPT login without leaking CLI output or attempting inference", (t) => {
  const { cwd } = setup(t);
  const fake = join(cwd, "codex");
  const run = () =>
    spawnSync(process.execPath, [cli, "doctor", "--json", "--live"], {
      cwd,
      encoding: "utf8",
      env: { PATH: cwd, HEALER_OPENAI_API_KEY: "private-key-data", OPENAI_API_KEY: "ambient" },
    });
  writeFileSync(
    fake,
    '#!/bin/sh\n[ -z "$HEALER_OPENAI_API_KEY$OPENAI_API_KEY" ] || exit 1\n[ "$*" = "login status" ] || exit 1\necho "Logged in using ChatGPT" >&2\necho "private-login-detail" >&2\n',
    { mode: 0o700 },
  );
  const valid = run();
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(JSON.parse(valid.stdout).stats.calls, 0);
  assert.doesNotMatch(valid.stdout + valid.stderr, /private-login-detail/);
  writeFileSync(fake, '#!/bin/sh\necho "Logged in using an API key private-key-data"\n');
  const wrong = run();
  assert.equal(wrong.status, 2);
  assert.doesNotMatch(wrong.stdout + wrong.stderr, /private-key-data/);
  assert.equal(existsSync(join(cwd, ".eval")), false);
});
