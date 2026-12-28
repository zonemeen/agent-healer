# Verify an order repair

[中文复跑说明](../../test/live/repair/README.md) · [Validation report](../../docs/validation-v0.6.0.md) · [Dataset](tasks.jsonl)

The [agent](orders.ts) submits approved orders to an in-memory SQLite service. It knows that the service needs an operation key. The initial tool description leaves out its format. The service requires `web/` followed by the complete order ID.

The worker reads one JSON line from stdin. It checks both the number of submission attempts and the IDs saved in the ledger. A unique index can hide repeated attempts if you check the final row count alone. The agent never gets the expected results.

## Offline

From the repository root, use Node.js 22.19+ and the project's pinned pnpm. This runs the order worker with a local model stub, including a refusal that must never create an order.

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
pnpm exec node --test --test-name-pattern="independent refusal" test/repair-verification.test.mjs
```

## Live

These commands use the source CLI and a signed-in Codex CLI. They spend model allowance. Run them in order from the repository root after the build. The shell commands use a new temporary workspace and the TypeScript support built into Node.js.

```sh
H="$PWD"
export PATH="$H/bin:$PATH" HEALER_BACKEND=codex
unset HEALER_ROOT HEALER_TRACE_ID HEALER_AGENT_ID HEALER_PROXY_RECORD
agent="$H/examples/verified-repair/orders.ts"
cd "$(mktemp -d)"
cp "$H/examples/verified-repair/system.md" .
cp "$H/examples/verified-repair/tasks.jsonl" .
head -n 7 tasks.jsonl > development.jsonl
healer init
healer proxy --agent orders --no-record --max-calls 9 -- \
  healer run development.jsonl --out before.json -- node "$agent"
```

Expect exit 1 if some orders failed. Exit 2 means execution stopped, so investigate before proceeding. [The seed script](../../test/live/repair/seed.mjs) uses the first task and four historical tasks to make decision cases. The last three rows stay out of diagnosis.

```sh
node "$H/test/live/repair/seed.mjs" orders
HEALER_BACKEND=offline healer test --recorded
```

If `submit` fails, verify the repair with live inference. If it already passes, keep that case for regression testing. Models can choose the right key without a change.

```sh
healer heal submit --recorded --max-calls 40 --timeout-ms 180000 \
  --verify-tasks tasks.jsonl -- node "$agent"
```

Look for three passing target decisions, no history regressions, a matching SDK request and ten passing business tasks. For machine-readable output, add `--json` before the separator **on that invocation**. Running the command twice launches a new repair. Do not use production credentials, data or endpoints.

Review the proposed diff. Only after approval, apply and run an independent smoke test in this temporary project.

```sh
healer apply
head -n 1 tasks.jsonl > smoke.jsonl
healer proxy --agent orders --no-record --max-calls 1 -- \
  healer run smoke.jsonl -- node "$agent"
```

The application should attempt one submission and store A-13. `apply` only writes the approved instruction. The final command explicitly runs the agent again.
