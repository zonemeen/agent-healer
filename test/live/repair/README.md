# 复跑 v0.6.0 修复验收

[验收报告](../../../docs/validation-v0.6.0.md) · [归档](../../../docs/verification-v0.6.0.json) · [订单示例](../../../examples/verified-repair/README.md)

只复核记录时，在已安装依赖的源码根目录运行下列命令。无需任何模型账号。

```sh
pnpm build
pnpm exec node --no-experimental-sqlite --test test/repair-evidence.test.mjs
pnpm exec node --test test/repair-verification.test.mjs
```

以下命令会使用 Codex 套餐额度。每次只选一组，按步骤检查退出码。请在可丢弃的本机目录运行，避免覆盖已有配置。订单用内存 SQLite，客服只查静态政策，Pi 只启用 read，在样例目录生成和读取两份配置。

## 准备

从仓库根目录执行。需要 Node.js 22.19+、pnpm 11.9.0 和有权使用 `gpt-6.2-sol`、`high` 的 Codex CLI。客服另需 uv，Pi 另需本机可执行的 `pi`。实测使用 Codex CLI 0.173.0 和 Pi 1.7.0。

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
H="$PWD"
RUN="$(mktemp -d)"
export PATH="$H/bin:$PATH" HEALER_BACKEND=codex PYTHONDONTWRITEBYTECODE=1
export LANGCHAIN_OPENAI_TCP_KEEPALIVE=0 LANGSMITH_TRACING=false LANGCHAIN_TRACING_V2=false
export NO_PROXY=127.0.0.1,localhost
unset HEALER_ROOT HEALER_TRACE_ID HEALER_AGENT_ID HEALER_PROXY_RECORD
codex login status
```

客服组在同一终端补装以下依赖。

```sh
uv venv --python 3.12 "$RUN/env"
uv pip install --python "$RUN/env/bin/python" -e "$H/python[langchain]" \
  'langchain==1.7.1' 'langgraph==1.3.6' 'langchain-openai==1.8.11'
export PATH="$RUN/env/bin:$PATH"
```

## 一组完整试验

将 `agent` 设为 `orders`、`support` 或 `pi`。每组使用新的空目录。在 Node 22.19+ 可直接运行示例 TypeScript。归档的主试验用 tsc 将同一份订单源码编译到仓库内的临时目录运行。

```sh
agent=orders
dir="$(mktemp -d "$RUN/$agent.XXXXXX")"
cd "$dir"
script="$H/test/live/repair/worker.mjs"
tasks="$H/test/live/repair/$agent.jsonl"
dev=21
reserved=9
full=24
case "$agent" in
  orders)
    target=submit
    script="$H/examples/verified-repair/orders.ts"
    tasks="$H/examples/verified-repair/tasks.jsonl"
    cp "$H/examples/verified-repair/system.md" .
    dev=9
    reserved=4
    full=10
    ;;
  support) target=returns ;;
  pi) target=external ;;
esac
cp "$tasks" tasks.jsonl
head -n 7 tasks.jsonl > development.jsonl
tail -n 3 tasks.jsonl > reserved.jsonl
healer init
healer proxy --agent "$agent" --no-record --max-calls "$dev" -- \
  healer run development.jsonl --out before.json --timeout-ms 180000 -- node "$script"
```

退出码 1 表示已经运行但有任务未通过。退出码 2 时先排查错误。检查 `before.json` 和 `healer trace last`，确认模型完成了请求。不要把启动失败当成修复样本。

```sh
node "$H/test/live/repair/seed.mjs" "$agent"
HEALER_BACKEND=offline healer test --recorded
```

脚本把第 1 项和第 4～7 项实际录制转换成 YAML。第 2～3 项的其他问法只参与业务比较，第 8～10 项在候选确定前不运行。若首项通过，可以保留用例，停止这轮修复。若出现与报告不同的失败分布，按实记录。

```sh
healer heal "$target" --recorded --max-calls 40 --timeout-ms 180000 --json \
  --verify-tasks tasks.jsonl -- node "$script" > checked.json
node -e 'const r=require("./checked.json"); console.log(r.stats,r.data.status,r.data.diff,r.data.verification)'
```

记录 `heal` 自身的退出码。查看候选之后，先在尚未应用补丁的目录补测留出任务的原始基线。失败结果与其他组同样保留，不拿留出任务重试诊断。

```sh
healer proxy --agent "$agent" --no-record --max-calls "$reserved" -- \
  healer run reserved.jsonl --out reserved.json --timeout-ms 180000 -- node "$script"
```

只有确认状态为 `verified`、补丁内容合理且验收通过时，才继续运行以下命令。冒烟与全量复测是两次显式运行。最后一条命令的[封装程序](observe.mjs)将新观测存到本地 `receipts/`，仅供合成任务使用。

```sh
healer apply --json > applied.json
head -n 1 tasks.jsonl > smoke.jsonl
healer proxy --agent "$agent" --no-record --max-calls 3 -- \
  healer run smoke.jsonl --out applied-smoke.json --timeout-ms 180000 -- node "$script"
mkdir receipts
healer proxy --agent "$agent" --no-record --max-calls "$full" -- \
  healer run tasks.jsonl --out recheck.json --timeout-ms 180000 -- \
  node "$H/test/live/repair/observe.mjs" "$script"
```

## 下游投递故障对照

另开订单组的空目录，按前文运行到 `healer test --recorded` 为止，保留未应用补丁的状态。实测复用了同一批原始订单决策和相应录制。随后单独运行以下命令。

```sh
healer heal submit --recorded --max-calls 20 --timeout-ms 180000 --json \
  --verify-tasks "$H/test/live/repair/dispatch.jsonl" -- \
  node "$H/test/live/repair/dispatch.mjs" > checked.json
```

在原始失败可复现、候选通过决策检查时，预期前两项通过，`cancelled-job` 的 `dispatched` 失败。测试服务故意跳过恢复任务的状态检查，内存队列出现已取消订单。此时 `heal` 返回 1，`healer apply` 返回 2，指令文件不变。没有网络投递。

原始数据库、完整报告和临时目录请保留在本机。复跑结果会受到模型版本、推理随机性及服务延迟的影响。
