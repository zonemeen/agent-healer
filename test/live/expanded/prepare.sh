#!/bin/bash
# Prepare selected live probes in a fresh temporary directory. Does not invoke a model.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
cd "${PROBE_ROOT:?Set PROBE_ROOT to a new temporary directory}"
mkdir upstream
book="${AGENT_BOOK:-$HOME/Desktop/自己的项目/ai-agent-book}"
react="${REACT_CORE:-$HOME/Desktop/自己的项目/react-agent-core}"
projects="${PROBE_PROJECTS:-$HOME/Desktop/开源项目}"
uv venv --python 3.12 env
uv pip install --python env/bin/python openai-agents==0.30.0 openai==3.76.1 mcp==2.4.1 \
    'pydantic-ai-slim[openai]==2.84.0' logfire==6.3.0 rich==15.0.0 \
    python-dotenv==1.2.4 requests==2.34.2 PyYAML==6.0.5
uv pip check --python env/bin/python
if [ "$#" -eq 0 ]; then set -- flight airline files erp rag approval memory context; fi
for group in "$@"; do
  case "$group" in
    airline)
      mkdir -p upstream/airline/examples
      touch upstream/airline/examples/__init__.py
      ref=8ec3798eb41d2718f0e8156e828a8e6ee92a5f25
      fetch_example() {
        if [ -n "${AGENTS_PY_ROOT:-}" ]; then
          cp "$AGENTS_PY_ROOT/examples/$1" "upstream/airline/$2"
        else
          curl --fail --location --retry 2 "https://raw.githubusercontent.com/openai/openai-agents-python/$ref/examples/$1" -o "upstream/airline/$2"
        fi
        test "$(git hash-object "upstream/airline/$2")" = "$3"
      }
      fetch_example customer_service/main.py main.py 1da067a3a7d772b96fac588a56dab2f679aa17a9
      fetch_example auto_mode.py examples/auto_mode.py 9a7b71fe712617cafc2675b70f68918074f74b35
      ;;
    files)
      mkdir upstream/mcp
      echo '{"name":"healer-files","private":true,"packageManager":"pnpm@11.9.0","dependencies":{"@modelcontextprotocol/server-filesystem":"2.6.0"}}' > upstream/mcp/package.json
      (cd upstream/mcp && pnpm install --ignore-scripts)
      ;;
    flight)
      uv pip install --python env/bin/python --target upstream/flight --no-deps pydantic-ai-examples==2.84.0
      PYTHONPATH="$PWD/upstream/flight" env/bin/python -c 'import importlib.util; assert importlib.util.find_spec("pydantic_ai_examples.flight_booking")' ;;
    erp) mkdir upstream/erp; cp "$book/chapter5/erp-agent/"{agent,demo,gold,questions,reference,seed}.py upstream/erp/ ;;
    rag) mkdir upstream/rag; cp "$book/chapter3/agentic-rag/"{agent,config,tools,offline_retriever,chunking}.py upstream/rag/ ;;
    approval)
      mkdir upstream/react-locked upstream/react
      cp -R "$react/"{src,package.json,pnpm-lock.yaml,tsconfig.json} upstream/react-locked/
      cp "$here/approval.ts" upstream/react-locked/
      (cd upstream/react-locked && pnpm install --frozen-lockfile --ignore-scripts)
      cp -R "$react/"{src,tsconfig.json} upstream/react/
      cp "$here/approval.ts" upstream/react/
      cat > upstream/react/package.json <<'JSON'
{"name":"healer-react","private":true,"packageManager":"pnpm@11.9.0","dependencies":{"tsx":"4.21.0","@langchain/core":"1.5.7","@langchain/langgraph":"1.8.2","@langchain/langgraph-checkpoint":"1.2.3","@langchain/openai":"1.9.1","langchain":"1.6.14","zod":"4.6.7"}}
JSON
      (cd upstream/react && pnpm install --ignore-scripts)
      ;;
    memory) test -x "$projects/SpecVoyage/backend/.venv/bin/python" ;;
    context) for p in pi opencode; do test -f "$projects/dsh-context-zoo/packages/$p/dist/pipeline.js"; done ;;
    *) echo "Unknown probe group $group" >&2; exit 2 ;;
  esac
done
