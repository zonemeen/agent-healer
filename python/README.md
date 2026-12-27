# Agent Healer for Python

Record an agent's decisions in a local workspace. Use the [Agent Healer CLI](https://github.com/zonemeen/agent-healer#quick-start) to inspect traces, save regression cases and compare results. The recorder requires Python 3.10+ and PyYAML. The CLI runs separately on Node.js 22.19+. Recording needs neither Node nor Codex.

For deterministic checks, set `HEALER_BACKEND=offline` when running the CLI. The SDK keeps your own application's provider settings. For live replay and repair, [choose a backend](https://github.com/zonemeen/agent-healer#choose-a-backend). Use Codex with ChatGPT or supply `HEALER_OPENAI_BASE_URL`, `HEALER_OPENAI_MODEL` and `HEALER_OPENAI_API_KEY` to the CLI with `HEALER_BACKEND=openai`. Keep credentials out of the project. `healer doctor --live` checks local settings without calling a model.

## Record an existing client

Install the [release wheel](https://github.com/zonemeen/agent-healer/releases/tag/v0.2.0) in your project's virtual environment. Keep the OpenAI client and provider settings you already use.

```sh
uv pip install https://github.com/zonemeen/agent-healer/releases/download/v0.2.0/agent_healer-0.2.0-py3-none-any.whl
```

```python
from agent_healer import wrap_openai

client = wrap_openai(existing_client)
```

Make a non-streaming `client.chat.completions.create(...)` call as usual. Sync and async calls are supported. To group steps, decorate your entry function with `@eval_agent` and tools with `@eval_tool` from `agent_healer`. For LangChain and LangGraph, the optional `langchain` extra provides `agent_healer.langchain.HealerCallback`.

Run `healer trace last` in the same directory or set `HEALER_ROOT` to a shared test directory. Raw requests and replies may be stored in `.eval/local.db`. Keep the database private and use test data. The recorder never submits your traces to a hosted evaluation dashboard.

[English guide](https://github.com/zonemeen/agent-healer#readme) · [中文接入指南](https://github.com/zonemeen/agent-healer/blob/main/README.zh-CN.md)
