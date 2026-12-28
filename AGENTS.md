# Agent Healer

Agent Healer evaluates agent runs and turns failed decisions into YAML regression cases.
Keep decision checks independent of business outcomes. In `examples/fulfillment.py`,
`--duplicate` produces the correct reply but submits an order twice.

## Working from source

Use Node.js 22.19+ and the pnpm version pinned in `package.json`. From the repository root,
run `pnpm install --frozen-lockfile --ignore-scripts`.

- Edit TypeScript in `src/`. Use `.js` extensions on relative imports. `bin/healer` and the
  tests load generated files from `dist/`. Run `pnpm build` before invoking either directly.
- Preserve `--json` and exit codes for `run`, `test`, `audit` and `compare`. Use 0 for success,
  1 for failed checks or regressions and 2 for input or execution errors.
- Keep `agent-healer/eval` (`src/eval.ts`) usable without SQLite, a model or a workspace.
  Share grading through `src/core.ts` and `src/rules.ts`. For read-only CLI checks such as
  `audit` without `--save`, use `readRules()` in `src/store.ts`. Constructing a `Store` creates `.eval/`.
- For trace format changes, check `src/protocol.ts`, `src/sdk.ts` and `python/agent_healer/`
  together. The Python tests replay Python recordings through the Node CLI.
- Keep public behavior and examples in sync across `README.md` and `README.zh-CN.md`.
  Update `python/README.md` for Python API changes and the help in `src/cli.ts` for CLI changes.

## Offline verification

Cover behavior changes with offline regression tests. `test/helpers.mjs` provides isolated
workspaces via `workspace(t)` and a model stub via `fake()`.

- For TypeScript changes, run `pnpm check` and `pnpm test` (includes a build).
  To run just the evaluation suite, use `pnpm build && pnpm exec node --test test/eval.test.mjs`.
- For Python or shared recording changes, build the CLI first, then run `pnpm run test:python`
  with Python 3.10+ and PyYAML 6+. For a fresh environment, run `uv venv --python 3.12`,
  `source .venv/bin/activate` and `uv pip install -e ./python`.
- For replay or grading changes, run `pnpm demo` against the archived evidence in `docs/`
  and cases in `examples/verified/.eval/`. For packaging, follow `.github/workflows/ci.yml`.

For a CLI smoke test after building, expect one passing decision, zero model calls and no new `.eval/`.
Use `--silent` when parsing JSON because pnpm appends a log line on exit 1.

```sh
HEALER_BACKEND=offline pnpm --silent run healer audit examples/quickstart.json --json
```

## Model calls and private data

- Keep raw traces, `.eval/local.db*` and credentials private. Reuse `src/privacy.ts` for redaction.
- Default to offline checks. `HEALER_BACKEND=offline` disables Healer inference only.
  Workers and custom evaluators can still execute real actions.
- `test --recorded` can call a semantic judge. `heal --recorded` requires live trials.
  For live replay, see `test/live/README.md` and cap calls with `--max-calls`.

## Code Review Rules

- Recording failures must preserve the original result or exception. Flag any retry that
  could execute a tool or business action twice.
- Flag comparisons that hide lost evidence or new violations on already failing cases.
  Keep missing usage distinct from a measured zero.
- Require three fresh target passes and protect prior passes before approving a repair.
  Keep holdouts out of diagnosis and retries. When verification rules change, bump
  `verificationVersion` in `src/heal.ts` so `apply` rejects stale approvals.
