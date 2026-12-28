# 0.6.0

- Run a trusted agent against a candidate before approving it with `healer heal <case_id> --verify-tasks tasks.jsonl -- <command>`. The existing decision-only workflow keeps its call count.
- Require evidence of the edit in a completed target SDK turn and the request received by the gateway. Run the specified business tasks once, after the decision checks and holdouts. Missing evidence, failed checks and budget overruns block approval.
- Recheck the approval, task file, direct worker script and optional evaluator at `apply`. Previous approvals require a new repair run.
- See the [order example](examples/verified-repair/README.md) and [validation report](docs/validation-v0.6.0.md) for offline controls, three live agents and a cancelled dispatch that failed business verification.

# 0.5.0

This release includes all changes since [0.2.0](https://github.com/zonemeen/agent-healer/releases/tag/v0.2.0). The intermediate milestones are grouped below by feature.

## Replay fixes

- Restore workspace paths for declared local readers in proxy child processes. Keep package versions such as `pnpm@11.9.0` intact during redaction.
- Recognize rejected operations and flattened file read errors when checking prerequisites and retries. Recheck pending patch approvals under the updated rules.
- Record Pi output token counts when the provider reports them.

## 0.2.1 · Validation and recording

- Check YAML cases and imported checkpoints against the same tool and JSON Schema rules. Invalid edits fail before live replay.
- Reject incomplete model turns and stale tool receipts. A recording fault preserves the original tool result or exception. Incomplete recordings fail trace verification.
- Recheck previously approved patches with the updated verification rules.

## 0.3.0 · Evaluation API

- Import `evaluate`, `compare` and the `Evaluator` type from `agent-healer/eval`. Deterministic evaluation works without SQLite or a provider.
- Supply named sync or async outcome graders. Offline `audit` only creates a workspace when saving a case.

## 0.4.0 · Complete tasks

- Run a JSON or JSONL dataset with `healer run tasks.jsonl -- <command>`. Each trial starts a fresh worker. Grade independent business evidence, decisions and budgets separately.
- Load trusted graders explicitly with `--evaluator`. The [order example](examples/fulfillment.py) detects duplicate commits even when the reply looks correct.

## 0.5.0 · Experiment comparison

- Save trial records with `run --out` or `test --out`. Inspect per-case stability, usage coverage, explicit dollar costs and tail latency.
- Use `healer compare` for experiments or `audit --against` for source records. Allow named model changes explicitly and gate percentage increases per metric.
- Treat lost evidence and new rule failures as regressions, including on cases that already failed. Keep missing usage distinct from zero.
