# Agent Healer for Python

Record an agent's decisions in a local workspace. Use the [Agent Healer CLI](https://github.com/zonemeen/agent-healer#quick-start) to inspect traces, save regression cases and compare results. The recorder requires Python 3.10+ and PyYAML. The CLI runs separately on Node.js 22.19+. Recording needs neither Node nor Codex.

For deterministic checks, set `HEALER_BACKEND=offline` when running the CLI. The SDK keeps your own application's provider settings. For live replay and repair, [choose a backend](https://github.com/zonemeen/agent-healer#choose-a-backend). Use Codex with ChatGPT or supply `HEALER_OPENAI_BASE_URL`, `HEALER_OPENAI_MODEL` and `HEALER_OPENAI_API_KEY` to the CLI with `HEALER_BACKEND=openai`. Keep credentials out of the project. `healer doctor --live` checks local settings without calling a model.

## Record an existing client

Install the recorder from [PyPI](https://pypi.org/project/agent-healer/) in your virtual environment. Keep the OpenAI client and provider settings you already use.

```sh
uv pip install "agent-healer==0.6.0"
```

```python
from agent_healer import wrap_openai

client = wrap_openai(existing_client)
```

Make a non-streaming `client.chat.completions.create(...)` call as usual. Sync and async calls are supported. To group steps, decorate your entry function with `@eval_agent` and tools with `@eval_tool` from `agent_healer`. For LangChain and LangGraph, the optional `langchain` extra provides `agent_healer.langchain.HealerCallback`.

Run `healer trace last` in the same directory or set `HEALER_ROOT` to a shared test directory. Raw requests and replies may be stored in `.eval/local.db`. Keep the database private and use test data. The recorder never submits your traces to a hosted evaluation dashboard.

For [repair verification](https://github.com/zonemeen/agent-healer/blob/v0.6.0/README.md#verify-a-repair-on-complete-tasks), use an instrumented Chat Completions client with the local endpoint and model supplied by the CLI. Run only trusted workers against disposable test data.

## Run a complete Python task

Install the Node CLI in your project with `pnpm add -D agent-healer@0.6.0`. It can run Python programs directly. The following example needs only the Python standard library. Save this row in `tasks.jsonl`.

```json
{"task_id":"packing","input":{"boxes":3,"each":9},"expected":{"units":27}}
```

Save the adapter as `worker.py`. In a real adapter, invoke the agent and read back the resulting state from your test system.

```python
import json
import sys

task = json.load(sys.stdin)
order = task["input"]
print(json.dumps({"actual": {"units": order["boxes"] * order["each"]}}))
```

```sh
pnpm exec healer run tasks.jsonl --repeat 3 --out before.json -- python3 worker.py
pnpm exec healer run tasks.jsonl --repeat 3 --out after.json -- python3 worker.py
pnpm exec healer compare before.json after.json
```

Each trial runs a new process and passes only `task_id` and `input` on stdin. The adapter can use `HEALER_MODEL` set by `--model` and return optional `usage` with tokens and explicit `cost_usd`. Keep stdout for one JSON result. Use a test environment and clean up side effects between trials. Offline mode still executes the command.

[English guide](https://github.com/zonemeen/agent-healer#readme) · [中文接入指南](https://github.com/zonemeen/agent-healer/blob/main/README.zh-CN.md)
