# Agent Healer

**English** · [简体中文](README.zh-CN.md)

Evaluate agents locally. Check individual decisions, run complete tasks against business outcomes, and compare reliability and cost across models. Save a failed decision as a YAML regression case, verify proposed fixes and review the diff before applying it.

A customer asks when an order will ship. The support agent calls the right tool, `lookup_policy`, with the wrong policy code. A [small test](examples/verified/.eval/cases/delivery.yaml) can require `code=DELIVERY`. The tool still supplies the shipping time, so the test stays useful when that policy changes.

## Quick start

An agent packs three boxes of nine units and reports 27. Your test passes. Would it catch 28?

Install the [CLI and TypeScript SDK](https://www.npmjs.com/package/agent-healer) in your project with Node.js 22.19+ and pnpm. The first install needs a network connection. The example runs offline without a source checkout, Codex or a model API key.

```sh
pnpm add -D agent-healer@0.6.0
pnpm exec healer init --example
pnpm exec healer audit .eval/example.json
pnpm exec healer probe .eval/example.json
```

`audit` reports `1/1` passed. `probe` prints `quantity · output-number · accepted` because the check only requires an integer. In `.eval/example.json`, change `"units": { "type": "integer" }` to `"units": { "type": "integer", "const": 27 }`. Repeat the last two commands. The original answer still passes and the wrong quantity is rejected. In a real project, get the expected value from an independent source.

`init --example` keeps existing files and leaves your regression suite alone. Run `HEALER_BACKEND=offline pnpm exec healer doctor` to check Node, SQLite, the config and the workspace without creating files.

| Goal | Next step |
| --- | --- |
| Run your own agent | Use [run](#run-complete-tasks) with a JSONL dataset and check the resulting business state. |
| Evaluate in code | Use [evaluate and compare](#evaluation-api) with optional custom evaluators. |
| Compare experiments | Inspect [stability and costs by model](#experiments-and-model-comparison). |
| Use an existing grader | Export [JSON checkpoints](#audit-an-existing-runner) and compare two runs with `audit`. |
| Keep your current provider | Wrap your client with the [TypeScript](#connect-from-typescript) or [Python](#connect-from-python) SDK. |
| Replay or repair a decision | [Choose a backend](#choose-a-backend) and run `test` or `heal` on a saved case. |
| Verify business results before applying a repair | [Run a test worker with the candidate](#verify-a-repair-on-complete-tasks) using the CLI. |

For Python recording, add the [Python SDK](#connect-from-python). The CLI runs without it. The [GitHub release](https://github.com/zonemeen/agent-healer/releases/tag/v0.6.0) also includes the packages and SHA-256 checksums.

## Run complete tasks

Run the [order example](examples/fulfillment.py) included in the package with Python 3.10+ and its standard library. It simulates a lost acknowledgement after a submission. The adapter checks the actual number of commits in SQLite separately from the assistant's reply.

```sh
examples=node_modules/agent-healer/examples
tmp="$(mktemp -d)"
pnpm exec healer run "$examples/tasks.jsonl" --repeat 3 --out "$tmp/before.json" -- python3 "$examples/fulfillment.py"
pnpm exec healer run "$examples/tasks.jsonl" --repeat 3 --out "$tmp/after.json" -- python3 "$examples/fulfillment.py" --duplicate
pnpm exec healer compare "$tmp/before.json" "$tmp/after.json"
```

The first version passes 6/6 trials. The second passes 3/6. The last two commands intentionally return `1`. Both versions give the expected answers, but the second submits an approved order twice. The comparison flags `approved/commits`.

Supply a JSON array or a [JSONL dataset](examples/tasks.jsonl) with one task per line. Each task needs a unique `task_id`, an `input` JSON value and at least one named check in `expected`. Use identifiers of up to 80 letters, digits, underscores, periods and hyphens, starting with an ASCII letter or digit.

```json
{"task_id":"approved","input":{"order":"A-13","approved":true},"expected":{"commits":1}}
```

- Healer validates the dataset before starting workers. It runs a fresh process for each trial in sequence, writing only `{"task_id":"approved","input":{"order":"A-13","approved":true}}` to stdin. Return one JSON object on stdout, e.g. `{"actual":{"commits":1},"usage":{"tokens":80,"cost_usd":0.002}}`. Read actual values from independent evidence. A missing result fails its check.
- To check a decision too, add `decisions.reply` with `agent_id`, `checks` and optionally `expected_tools` to the dataset. Return `request`, `response` and optionally `protocol` under the same name. A trial must pass its decisions, business checks and budgets.
- `--timeout-ms` defaults to `timeout_ms` in the configuration, initially 120000. A timeout, launch error, nonzero exit, invalid response or stdout over 8 MiB aborts the run with code `2`. Healer never retries a failed command. Each trial gets a new `HEALER_TRACE_ID`.
- `HEALER_BACKEND=offline` disables Healer's own inference. `run` still executes the command with the inherited environment, excluding `HEALER_OPENAI_API_KEY`. Processes share files and external services. Use trusted code and limited credentials in a test environment. Your adapter handles setup and cleanup. `--repeat` repeats real actions.

## Evaluation API

`agent-healer/eval` works without SQLite, a model or an initialized workspace. `evaluate` accepts arrays of checkpoints, outcome observations or both. It runs synchronously by default and returns a Promise when given `evaluators`. This example runs as an ES module.

```js
import { evaluate, compare } from "agent-healer/eval";

const rows = actual => [{
  task_id: "packing",
  outcomes: { weight: { expected: 27, actual, evaluator: "near" } }
}];
const near = ({ expected, actual }) => {
  const pass = typeof actual === "number" && Math.abs(actual - expected) <= 0.02;
  return { pass, score: pass ? 1 : 0 };
};
const options = { evaluators: { near } };
const before = await evaluate(rows(27.01), options);
const after = await evaluate(rows(28), options);
console.log(compare(before, after).regressed.outcomes); // ["packing/weight"]
```

- Import the TypeScript types `Evaluator`, `Verdict`, `Evaluation` and `Comparison` from the same entry point. A sync or async evaluator receives `{task_id, name, input, expected, actual}` and returns `{pass, score?, reason?}`. The optional score ranges from 0 to 1. The boolean `pass` determines the result. Missing actuals fail without calling the evaluator. Keep sensitive data out of `reason`.
- For the CLI, load named exports such as `export function near(...)` from a trusted module with `--evaluator ./checks.mjs`. Add `"evaluators":{"weight":"near"}` to a `run` task or `"evaluator":"near"` inside an `audit` outcome. Unspecified checks use exact JSON comparison.
- `compare(before, after)` accepts raw arrays or in-memory reports. For custom checks, call `evaluate` on each side with the same function references. Pairing data stays out of JSON exports. To compare across processes, retain the source rows for `audit --against` or use experiment files. The library uses built-in budgets by default. Supply `{root, config}` to set the workspace and limits explicitly.

## Experiments and model comparison

Save runs from `run` or `test` with `--out new-file.json`. Existing files are protected. Each file contains trial verdicts, usage, model labels, timestamp, the Git commit when available, and digests of the dataset and grading policy. Raw requests, answers, expected and actual values and the command line stay out of the file. Use non-sensitive labels. `test --recorded` can grade a recording once. Live `test --repeat 3 --out run.json` requests new decisions.

- In `--json`, `summary.by_task` gives the pass rate per case, `consistent` counts cases passing every trial and `unstable` lists mixed results. `usage` reports measured samples, total, mean and P95 per metric. `run` measures process duration. The adapter can report total `tokens`, `output_tokens`, `cost_usd`, `tool_calls` and `steps`. `test` counts the selected decisions, excluding other trace steps and judge costs. Dollar costs require explicit data. Missing values stay distinct from zero.
- `healer compare before.json after.json --allow-model-change --max-increase tokens=20%` permits two different named models with the same dataset, checks, policy, run kind and repeat count. `run --model NAME` sets `HEALER_MODEL` for the adapter, which selects the actual model. Live `test` uses the configured backend.
- Set `--max-increase` once per metric. Gates compare P95 for `latency_ms` and means for other metrics. A gate with incomplete coverage returns `2`. Any positive increase from zero exceeds a percentage limit. `audit --against` accepts the same flags. In code, use `{allowModelChange: true, maxIncrease: {tokens: 20}}`.
- `run` and `test` return `0` when all trials pass and `1` on failed checks or budgets. Comparison returns `1` for regressions, including new violations on failing cases, lost measurements and exceeded limits. It returns `0` for no regressions and `2` for unpaired data or execution errors.

## Choose a backend

Installing, initializing, recording with an SDK, running `audit` or `probe` and replaying deterministic checks with `test --recorded` all work without Codex. The SDK leaves your application's model connection intact. Your application can still make its own calls.

| `HEALER_BACKEND` | Healer behavior | `doctor --live` |
| --- | --- | --- |
| `offline` | Blocks Healer model calls. Use explicit checks such as `flag last --contains READY -m "Check status"`. | Exits with `2` because live calls are disabled. |
| `codex` (default) | Uses the Codex CLI with ChatGPT, `gpt-6.2-sol` and `high` reasoning effort. Live calls use your plan. | Checks local ChatGPT login. With plain `doctor`, missing login or CLI is a warning. |
| `openai` | Sends Chat Completions to the endpoint you select. No Codex installation or login needed. The service may bill you. | Validates the three settings below locally. |

Neither form of `doctor` sends a model request or checks remote access. To use a compatible endpoint, inject `HEALER_OPENAI_API_KEY` from your secret manager. Set the API base including its version path and choose a model served there. Here is an example for a local server.

```sh
export HEALER_BACKEND=openai
export HEALER_OPENAI_BASE_URL=http://127.0.0.1:8000/v1
export HEALER_OPENAI_MODEL=your-model
# Supply HEALER_OPENAI_API_KEY in this process's environment.
pnpm exec healer doctor --live
```

Healer appends `/chat/completions`, uses bearer authentication and overrides the recorded model name. Use HTTPS for remote hosts. HTTP is limited to loopback. No redirects, provider fallback or automatic use of your application's `OPENAI_*` variables. Keep credentials out of YAML, prompts and source control. The `model` and `effort` fields of `.eval/config.yaml` are Codex settings.

For one live request, save the quick-start decision with `pnpm exec healer audit .eval/example.json --save quantity -m "Check units"`, then run `pnpm exec healer test quantity --max-calls 1`. Use a fresh workspace or a unique case ID. For recorded replay, keep the original local database and add `--recorded` to `test`.

- Replay supports one non-streaming text or function completion. Feedback inference, semantic grading, diagnosis and `heal` also need `response_format: {"type":"json_object"}` and schema-conforming JSON. The [backend tests](test/backend.test.mjs) use a local HTTP fixture. Check your service's capabilities before using real data.
- `test --recorded` can still call a semantic judge. `heal --recorded` still needs live trials. Changing the backend, endpoint or model separates judge caches and invalidates pending repairs. Native `codex-text` replay requires the Codex backend.

## Replay the full demo from source

Use Node.js 22.19+ and pnpm 11.9.0. After installing dependencies, the demo runs locally without a model account or API key.

```sh
git clone https://github.com/zonemeen/agent-healer.git
cd agent-healer
pnpm install --frozen-lockfile
pnpm demo
```

The demo rechecks four archived repairs and a combined suite of nine cases. The original examples and console output are in Chinese. Look for **3/3** on each repair and **9/9** on the final line. The initial combined run passed 8/9. A manual clarification to the Pi tool description resolved the last failure.

To repeat the original Codex run, sign in to the Codex CLI with a ChatGPT account that can use **`gpt-6.2-sol` at `high` reasoning effort**. The following replay uses your plan allowance and caps the run at ten model calls.

```sh
codex login status
HEALER_BACKEND=codex pnpm run replay:live
```

## From a trace to a fix

Choose a live backend first. This optional walkthrough uses the [LangChain support agent](examples/support.py), Python 3.12 and [uv](https://docs.astral.sh/uv/). Start in the repository root. The commands create a temporary workspace. The agent reads a local policy table and may reply in Chinese.

```sh
pnpm build
export HEALER_HOME="$PWD"
export PATH="$HEALER_HOME/bin:$PATH"
cd "$(mktemp -d)"
uv venv --python 3.12 .venv
uv pip install --python .venv/bin/python -e "$HEALER_HOME/python[langchain]" \
  'langchain==1.7.1' 'langchain-openai==1.8.11'

healer init
healer proxy --agent support --no-record -- .venv/bin/python \
  "$HEALER_HOME/examples/support.py" 'I just bought an in-stock jacket. When will it ship?'
healer trace last
```

The LangChain callback records this run. `--no-record` prevents duplicate recording by the proxy. Inspect step 1 and save the expected call.

```sh
healer flag last --id delivery --step 1 --must-call lookup_policy \
  --args code=DELIVERY -m "Shipping questions require the DELIVERY policy code."
healer test delivery --recorded
```

Review `.eval/cases/delivery.yaml`. To require exactly one call in that step, add `call_count: 1` as in the [checked-in case](examples/verified/.eval/cases/delivery.yaml).

```yaml
checks:
  call_count: 1
  must_call:
    - tool: lookup_policy
      args: { code: DELIVERY }
```

An incorrect recorded decision gives exit code `1`. If the agent already chose `DELIVERY`, keep the passing case for future regressions. If it failed, try a repair.

```sh
healer heal delivery --recorded
```

Healer reproduces the failure with a fresh unpatched decision. If a fix passes three independent trials and preserves earlier passing cases, the CLI prints a diff. Run the following commands only after reviewing a verified diff.

```sh
healer apply
healer test
```

Rerun the same `healer proxy` command to check the entire task. In this example the policy tool should return **within 48 hours of payment**, and the answer should agree. A replay checks the next decision without running tools. Only the full agent run tests the result a customer sees.

## Verify a repair on complete tasks

Use `--verify-tasks` to require business checks before `apply`. In the [order example](examples/verified-repair/README.md), the worker checks both the number of submissions and the actual order IDs in SQLite.

```sh
pnpm exec healer heal submit --recorded --max-calls 40 --verify-tasks tasks.jsonl -- node orders.ts
```

Use a specific case and the [same task format as `run`](#run-complete-tasks). Include its `source.task_id` or, if absent, the case ID. The first candidate to clear three fresh decision trials, history and any holdouts runs the worker **once per task**. The worker gets only `task_id` and `input` on stdin. Return `actual` from independent evidence. Verification tasks never enter diagnosis or trigger a retry.

- Use an instrumented Chat Completions client or the Pi extension with the supplied `OPENAI_BASE_URL`, `OPENAI_API_KEY` and `HEALER_MODEL`. Each gateway turn must match the messages and tools in an SDK recording. The edit must appear in a completed turn for the target agent and task. Native `codex-text` replay is unsupported here.
- Each task gets a temporary working directory and `HEALER_ROOT` with the candidate, active instructions, configuration and an empty recording database. Put fixtures there at startup. Resolve imports relative to the worker file. **Use trusted test code only.** Processes and custom evaluators can still access other files, credentials and remote services. Use test accounts and disposable data.
- `--max-calls` covers diagnosis, replay and gateway requests together. Budget at least one extra call for the target and allow for all other turns. Direct external requests bypass this limit. `--timeout-ms` bounds each worker. Omit `--verify-tasks` to keep the existing decision-only flow and call count.
- `--json` reports `data.verification` with `target`, `loaded`, `trials` and `calls` when the worker stage runs. Exit `0` requires a verified patch and every task passing. Exit `1` means no approved patch, including a failure that no longer reproduces. Exit `2` indicates an input or execution error. Missing evidence fails its check.
- Review the diff, then run `healer apply`. It rechecks the approval, workspace, task file, optional `--evaluator` and direct worker script (for example `node file.mjs` or `python3 file.py`) without repeating business actions. Imported dependencies, environment variables and external state can change independently. Rerun verification after changes. Older approvals require a fresh `heal`.

## Connect your own agent

Run these commands in the project where you installed the CLI. Replace `python3 my_agent.py` with its launch command. The proxy sends requests to the selected live backend and can incur charges. Use a test environment because the agent can still run real tools.

```sh
pnpm exec healer proxy -- python3 my_agent.py
pnpm exec healer trace last --json
```

The rest of this guide uses `healer` for brevity. Run `pnpm exec healer` with a local install. From a source checkout, run `pnpm build` and `export PATH="$PWD/bin:$PATH"` in the repository root.

| Integration | When to use it |
| --- | --- |
| Local proxy | Your OpenAI Chat Completions client honors `OPENAI_BASE_URL` and `OPENAI_API_KEY`. Healer listens on `127.0.0.1` and passes the child process a temporary endpoint and token. |
| [TypeScript](examples/order.ts) or [Python](python/agent_healer/sdk.py) SDK | Wrap a non-streaming client with `wrapOpenAI` or `wrap_openai`. Use `evalAgent` / `evalTool` or `eval_agent` / `eval_tool` to group agent and tool calls. Direct wrappers keep the client's configured provider. |
| [LangChain / LangGraph](examples/support.py) | Use `callback.instrument(model)` and pass `config={"callbacks": [callback]}` to record nodes, tools and model turns. |
| [Pi](examples/pi.mjs) | Load `dist/pi.js`. The read-only example uses a temporary configuration and enables only the `read` tool. |

To use the selected live backend while the SDK or extension handles recording and rules, use `healer proxy --no-record -- <command>`. The live proxy supports Chat Completions text and function tools. It emits SSE chunks after the turn completes.

For a function with a fixed set of required string fields, the Codex adapter accepts an argument object and serializes it once. This preserves nested quotes and newlines in generated files. Optional, dynamic or mixed fields keep the JSON string format. Recorded calls still use the Chat Completions format.

One child process represents one task by default. For long-running services, start `healer proxy` by itself and supply `X-Healer-Trace-Id` per task. Use a returned `X-Healer-Span-Id` as `X-Healer-Parent-Span-Id` to link a later call in the same task.

Some local readers require absolute paths. When the child's original messages contain the workspace root, the proxy expands `<WORKSPACE>/…` in declared string arguments named `path` or `file_path` for `read`, `read_file` and `read_text_file`. Only the reply to the child gets the expanded path. Standalone proxies and write tools skip this step. The host still enforces file permissions.

For recorded runs, give each agent invocation its own parent span. Retries are counted per invocation. Overlapping failures of the same tool with the same arguments count as one attempt when timing is available. Older recordings without end times are checked in recorded order. Use named fields such as `{path: "report.txt"}` or Python's `path="report.txt"` for path checks. A bare positional string has no reliable field name.

### Connect from TypeScript

If your application imports the SDK at runtime, use `pnpm add` instead of `pnpm add -D` in the quick start. Keep your existing OpenAI client. This example uses OpenAI JS 7.82.1. Both ESM and CommonJS work. For CommonJS use `const { wrapOpenAI } = require("agent-healer")`.

```ts
import OpenAI from "openai";
import { wrapOpenAI } from "agent-healer";

const client = wrapOpenAI(new OpenAI());
const { data, request_id } = await client.chat.completions.create({
  model: process.env.HEALER_MODEL!,
  messages: [{ role: "user", content: "What is the shipping policy?" }],
}).withResponse();
```

Direct runs use the configured provider. Set your own model and credentials. To use the selected Healer backend, launch this wrapped program with `healer proxy --no-record -- <command>`. The proxy supplies the model name and local connection settings.

The wrapper records non-streaming Chat Completions through `await`, `.withResponse()`, `.asResponse()` and `.parse()`. HTTP retries of one SDK request count as one step. With `.asResponse()` the caller gets the original response immediately and recording finishes when the copy has been read. Responses calls pass through without recording. For streaming Chat, let `healer proxy -- <command>` handle recording.

### Connect from Python

Use Python 3.10+. Add the [Python SDK](https://pypi.org/project/agent-healer/) to your uv project and wrap your existing sync or async OpenAI client. Python can record without Node. Use the Node CLI above to inspect traces and replay cases.

```sh
uv add "agent-healer==0.6.0"
```

```python
from agent_healer import wrap_openai

client = wrap_openai(existing_client)
```

Make a non-streaming `client.chat.completions.create(...)` request, then run `pnpm exec healer trace last` from the same directory. To share a workspace across different working directories, set `HEALER_ROOT` to the same existing test directory.

### Audit an existing runner

A runner that already checks files, executed code or browser state can export [JSON checkpoints](examples/checkpoints.json) instead of routing traffic through a proxy. From this repository after `pnpm build`, try the synthetic packing example in a scratch directory.

```sh
repo="$PWD"
cd "$(mktemp -d)"
"$repo/bin/healer" audit "$repo/examples/checkpoints.json" --json
"$repo/bin/healer" audit "$repo/examples/checkpoints.json" --save packing-1 -m "Return a numeric unit count"
"$repo/bin/healer" test packing-1 --recorded
```

All three commands intentionally exit with `1`. The first answer gives the correct quantity as a string. The second passes the integer check but reports 28 units for three boxes of nine. The runner supplies `task_passed` for the whole task. Healer computes `pass` for each decision independently. Either failure yields `1`. Malformed input yields `2`. Count a shared `task_id` once.

- If the runner controls which functions must be available, add a top-level `expected_tools` list to the checkpoint. For example, `["read", "write"]` requires exactly those tools, in either order. Tool references in the checks are validated against this list. A missing or extra tool yields `stage: "setup"` and exit code `1`. The decision is skipped. Fix the host configuration and record a new request before saving a case.
- Supply unique checkpoint IDs, the original request and response, and deterministic checks written independently of the answer. The offline audit forbids model rubrics and makes zero model calls. It is read-only by default. Only `--save ID -m "reason"` initializes the workspace and saves a redacted case and its recording. Saving stops if redaction changes the verdict. Replace sensitive data with distinct synthetic values first and keep the source file private.
- For plain Codex CLI generation use `replay: "codex-text"` with exactly the model, reasoning effort and two text messages shown in the example. Include the complete system instructions. Tools, media and response wrappers are unsupported in this mode. Other models and efforts can be audited offline. Native replay requires `gpt-6.2-sol` and `high`. Omit `replay` for ordinary chat requests.
- Save each variation you want to protect. Failed cases sharing the same agent, task ID and identical checks each need three fresh passes during repair. Already passing cases remain regression checks. A verified decision still needs a full rerun in the original application before adoption.

### Check what your assertions catch

Run `./bin/healer probe examples/checkpoints.json` from the built checkout. The failing `packing-1` decision is skipped. For `packing-2`, removing a required field fails and inserting JSON whitespace passes. Changing the count from 28 to 29 also passes. The rule checks the type, so the runner still needs to verify the quantity.

`probe` uses the same inputs and local rules as `audit`. It makes one change at a time to passing decisions. In `--json`, `contract` covers explicit violations, `format` covers formatting changes and `review` identifies changes that need independent evidence. For example, the probe tries changing one string, number and boolean separately in the first call's arguments or JSON reply. Check whether accepted edits such as a repeated call or a withdrawn answer are valid for your task. Variants never inherit the original task verdict.

The command runs no model or tool and creates no workspace or cases. Exit `0` means the diagnostic completed. Invalid data or configuration returns `2`. Use `audit` to check the original task.

### Compare task outcomes

Read actual values from the application, such as returned rows, a saved file or an action log. Set expectations from a separate source. Add an observation to the same JSON array as the decisions, or use observations alone.

```json
[
  {
    "task_id": "packing",
    "outcomes": {
      "units": { "expected": 27, "actual": 27 },
      "events": { "expected": ["approved", "shipped"], "actual": ["shipped", "approved"] }
    }
  }
]
```

From the repository root after `pnpm build`, compare the [candidate](examples/outcomes-after.json) with the [baseline](examples/outcomes-before.json).

```sh
./bin/healer audit examples/outcomes-after.json --against examples/outcomes-before.json
```

Both runs pass 1/2 checks. The candidate fixes `packing/units` but ships before approval, so `packing/events` regresses and the command exits with `1`. With `--against`, `0` means no new failures. Omit that option to require all checks to pass. Invalid or unpaired data returns `2`.

- Within each run, share a `task_id` only across decisions and outcomes from the same execution path. Use separate IDs for independent paths. A task passes when all supplied outcomes and any reported `task_passed` pass. Decisions are scored separately.
- Use unique outcome names per task. JSON types, values and array order must match. Missing `actual` fails even when `expected` is `null`. Encode integers outside JavaScript's safe range as strings on both sides.
- Keep IDs, agents, user messages, sampling settings, tool schemas (including `strict`), checks and expectations stable. Keep the model fixed unless you explicitly allow two named models with `--allow-model-change`. Instructions, tool descriptions and intermediate results may change. For observations, include `input` to check pairing or verify identical inputs in the runner.
- In `--json`, see `data` for decisions and `summary` for scores and disagreements. Under `comparison.improved` and `comparison.regressed`, `issues` tracks distinct rules (e.g. `job/outside/edit`) even on an already failing decision. Checks skipped due to setup errors do not count as changes. `usage` tracks added or lost measurements (e.g. `job/tokens`). Zero is measured. Losing a measurement is a regression. Outcome values stay out of reports and saved cases.

**Other recording formats.** Set a checkpoint's `protocol` to `responses` for OpenAI Responses or `anthropic` for Anthropic Messages and supply the [native request and completed response](test/recordings.test.mjs). Offline audit supports text and function calls with inline history. Supply the final response after streaming. Media, server-side history, built-in tools and provider-specific replay or `--save` are unsupported. No provider login is needed.

The [submission example](examples/submission.mjs) counts synthetic commits by branch and operation ID. Both runs attempt the operation twice. A safe retry commits once, while a duplicate write commits twice. From the checkout root, the last command should return `1` for the `order-7-primary/commits` regression. Replace `duplicate` with `unavailable` to test missing evidence.

```sh
tmp="$(mktemp -d)"
pnpm --silent exec node examples/submission.mjs retry > "$tmp/before.json"
pnpm --silent exec node examples/submission.mjs duplicate > "$tmp/after.json"
HEALER_ROOT="$tmp" ./bin/healer audit "$tmp/after.json" --against "$tmp/before.json"
```

### Catch regressions in GitHub Actions

Copy the [example workflow](examples/agent-checks.yml) to `.github/workflows/agent-checks.yml` in your project. Commit the updated `package.json` and `pnpm-lock.yaml`. Export a sanitized `checkpoints.json` from your test runner or copy the [small example](examples/quickstart.json) for a first run. No model credentials are needed.

`audit` fails the check on any failing assertion. To fail only on new regressions, use `pnpm exec healer audit checkpoints.json --against baseline.json` as the last step. Keep the same inputs, identifiers and expectations across runs. Keep raw databases local.

## Command reference

| Command | Behavior |
| --- | --- |
| `healer doctor [--live]` | Check local prerequisites for the selected backend. `--live` requires a configured live backend. |
| `healer init [--example]` | Set up the workspace. Optionally create `.eval/example.json` without overwriting it. |
| `healer probe checkpoints.json` | Challenge passing decisions offline to identify gaps in your checks. |
| `healer audit checkpoints.json` | Check existing decisions offline. Add `--save ID -m "reason"` to keep one case. |
| `healer run tasks.jsonl --out run.json -- python3 worker.py` | Run complete tasks and check their business outcomes. |
| `healer compare before.json after.json` | Compare experiments by case and by measured usage. |
| `healer audit new.json --against old.json` | Compare paired runs offline and fail on any regression. |
| `healer trace last --json` | Inspect a redacted trace. Replace `last` with a specific trace ID when several tasks share a workspace. |
| `healer flag last -m "feedback"` | Create a case from feedback. Use `--step 2` or `--agent NAME` to resolve ambiguity. |
| `healer test [case_id]` | Request a fresh decision for one case or the whole suite. Use `--recorded` to grade the original local recording. Semantic checks can still call the model. |
| `healer test --smoke` | Run the smoke tier. Automatic selection takes up to two cases per group and fifteen overall. |
| `healer test delivery --repeat 3` | Require three independent live passes, with fresh semantic grading on each trial. |
| `healer heal [case_id]` | Try to repair a single reproducible failure. `--recorded` uses local recordings for the baseline and still runs live verification. |
| `healer heal <case_id> --verify-tasks tasks.jsonl -- <command>` | Require the candidate to be loaded by the agent and all specified tasks to pass before approval. Supports `--evaluator`, `--timeout-ms` and `--json`. |
| `healer apply` | Write the latest verified change after checking for stale inputs. Git commits remain manual. |
| `healer calibrate delivery --flip -m "correction"` | Replace a case only if the new check flips the recorded verdict. Safety and budget failures cannot be overridden this way. |

`healer test` exits with `0` for success, `1` for a failed assertion, or `2` for a configuration, data or inference error. `proxy` forwards the child process exit code. Use `--json` on evaluation commands for structured results and usage.

### How verification works

1. Healer checks budgets, repeated errors, prohibited actions and tool schemas. It then evaluates tool names, typed arguments, ordering, literal text and JSON output. Each positive semantic verdict must cite the span ID and quote the current answer or one of its outgoing calls. Earlier tool results provide context only.
2. Live `test` and `heal` use the same replay input. If the local recording reproduces the saved YAML request exactly, Healer restores any omitted redacted history (`context: restored`). Otherwise it uses the YAML request (`context: slice`), including manual edits. For older bound prompts, restoration requires an exact match to the original prompt or a complete paragraph prefix. If the unpatched target passes, there is no repair to apply.
3. Healer tries up to two changes to a prompt, tool description or keyword-triggered skill. For a runtime problem it can recommend a code change for a developer. Each proposed patch must pass three fresh target trials and a replay of all previously passing cases. `verified` can coexist with older failures, which `heal --json` lists under `remaining`.
4. Reserve independent inputs with `healer flag last --holdout -m "reason"`, `healer audit file.json --save ID --holdout -m "reason"` or `tier: holdout` in YAML. Healer rejects holdouts that duplicate another case’s model input before or after the proposed change. Holdouts stay out of diagnosis and retries. The first candidate to clear development checks gets one fresh trial per holdout. A failure ends the run without a diff or an applicable change. Full `healer test` includes holdouts. `--smoke` skips them.
5. A failed model process invalidates the run even if it already emitted an answer. Run `heal` again if the verification version, effective configuration, cases or replay inputs change, or if a newly passing case would regress. `apply` checks these conditions before writing.

Recorded multi-turn runs and single turns with an agent parent count the recorded model calls as steps. A standalone decision estimates steps from message history. Missing token or latency data can limit the reported scope even when the step count is known.

If a tool writes both plans and deliverables, narrow the second action in YAML. With `must_call_before: {tool: read, before_tool: patch, before_args_match: "Add File: outputs/"}`, the agent may save a plan first. Adding an output file still requires a successful read. The match is a literal substring of serialized arguments. The host still enforces file permissions.

Use explicit checks such as `--must-call read --args VERSION --before edit`, `--forbid write`, `--contains TEXT` or repeated `--rubric QUESTION`. A prerequisite needs a successful tool result before the later action. Parallel requests alone cannot establish order. Review any `args_match` substring fallback in the YAML. Use `args` for typed fields, `args_schema` for tool arguments and `output_schema` for JSON replies.

## Data and model usage

- **Local files.** `.eval/config.yaml` sets budgets, denied tools and prompt mappings. Review `.eval/cases/`, `.eval/tool-overrides.yaml`, `.eval/rules/` and `.eval/skills/` before sharing them. Keep `.eval/local.db` and its SQLite sidecar files private. They can contain original requests, responses and patch evidence.
- **Prompt changes.** Use `bindPrompt("orders", "system.md")` or `bind_prompt("orders", "system.md")` to bind a workspace `.md` or `.txt` file. Symlinks are rejected. Standalone rules, tool descriptions and [skills](examples/skills/pi/rule-a48ba4a30e/SKILL.md) need an active proxy, wrapper or extension to load them. Skill triggers match one to five literal phrases in the latest user message, ignoring case.
- **Live requests.** The selected backend can receive messages, prior tool results, tool definitions and diagnostic evidence. Healer attempts to mask common secrets, personal details and local paths, but redaction can miss values or change behavior. Use test data and limited permissions. A real agent can execute tools and change state.
- **Replay context.** Restoring earlier messages and tool receipts can increase input tokens without adding a model call. File, image and audio attachments are omitted. To limit replay to the saved conversation, copy the reviewed YAML and required instructions to a clean workspace without the recording database.
- **Call limits.** The default is 32 calls per command. Set `--max-calls N` to adjust it. For `N` cases including `H` holdouts, a successful first repair needs at least `2N − H + 3` live calls or `N + 4` with a recorded baseline. Each additional failing development variation of the target costs two more calls per attempt. Additional controls, semantic grading and retries can cost more.

## What we tested

| Run | Result |
| --- | --- |
| [Two-model evaluation](docs/validation-paired.md) | After correcting the retail grader, **31/38** live trials met their business requirements and **28/38** passed both decision and business checks. Separately ran 240 airline tool trials and audited five historical telecom traces. [Offline tests](test/paired.test.mjs) |
| [v0.6.0 repair verification](docs/validation-v0.6.0.md) | On 12 offline controls, task verification blocked **5** additional bad approvals and preserved all **4** good repairs. Three live agents passed **15/30** tasks before repair and **30/30** during verification. A separate faulty dispatcher failed on a cancelled job. [Offline evidence](test/repair-evidence.test.mjs) |
| [v0.5.0 project runs](docs/validation-v0.5.0.md) | Across six projects, **27/27** selected decisions passed and **22/27** trials met their business requirements. The [offline test](test/validation.test.mjs) reproduces a simulated deletion after rejection and a package version masked as an email address. |
| [Backend tests](test/backend.test.mjs) | With an empty executable search path, checked offline recording, a local Chat Completions endpoint, function calls, evidence grading, repair and failure handling. |
| [Initial evaluation](docs/validation-v0.1.1.md) | 17 complete tasks and 3 isolated node scenarios passed across six groups, including Pi, LangChain, a TypeScript order agent and PydanticAI. [Run evidence](docs/verification-v0.1.1.json) |
| [Expanded evaluation](docs/expanded-validation.md) | **59/68** business checks passed on the first run across eight groups. Six Chinese airline FAQ cases and three approval flows failed. After isolated changes, all **19/19** checks in those two groups passed. The other 49 retained their original results. |
| [Additional checks](docs/expanded-evidence.json) | Eight representative scenarios passed three trials each. Twelve generated SQL queries matched independent results on ten datasets each. |
| [Offline comparison test](test/expanded.test.mjs) | Rechecks 283 archived outcomes on 68 tasks. Reversing the comparison flags all nine known regressions with zero model calls. |

The approval runtime still emitted `agent.error` during interruptions. Some decisions passed while the actual workflow failed. For approvals, inspect the action log. For file edits and database queries, check the resulting state or returned rows.

[68 scenarios](docs/expanded-scenarios.csv) · [9 replay cases](examples/verified/.eval/cases) · [Original run guide](test/live/README.md) · [Expanded run guide](test/live/expanded/README.md)

The detailed reports and run guides are in Chinese. Some live scenarios require separate source checkouts. The offline tests use the included fixtures.

## Development

After installing dependencies, run these checks from the repository root. The Python tests require Python 3.10+, PyYAML 6+ and the CLI built by `pnpm test` or `pnpm build`.

```sh
pnpm check
pnpm test
pnpm run test:python
pnpm demo
```

## License

The [MIT License](LICENSE) allows commercial use, modification and distribution of Agent Healer. Keep the copyright and permission notices in all copies or substantial portions of the software.
