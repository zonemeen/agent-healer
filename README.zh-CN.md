# Agent Healer

[English](README.md) · **简体中文**

Agent Healer 是本地运行的 Agent 评测工具。你可以检查单步决策，执行完整任务并核对业务结果，也可以比较不同模型的稳定性、用量和成本。把失败的决策保存为 YAML 回归用例后，还可以验证修复建议并审阅差异。

比如顾客问现货多久能发出，客服调对了 `lookup_policy`，却传错了政策码。[一条用例](examples/verified/.eval/cases/delivery.yaml)就能要求它传入 `code=DELIVERY`。具体发货时限仍由工具返回，以后政策变了，这条测试也能继续用。

## 快速开始

用一个正确答案检查评测规则。3 箱货，每箱 9 件，Agent 回答 27 件。如果它答成 28 件，你的测试能发现吗？

在已有项目中使用 Node.js 22.19+ 和 pnpm 安装 [CLI 和 TypeScript SDK](https://www.npmjs.com/package/agent-healer)。首次安装需要联网。示例可离线运行，无需克隆源码、安装 Codex 或提供模型密钥。

```sh
pnpm add -D agent-healer@0.6.0
pnpm exec healer init --example
pnpm exec healer audit .eval/example.json
pnpm exec healer probe .eval/example.json
```

`audit` 显示 `1/1` 通过。`probe` 显示 `quantity · output-number · accepted`，因为规则只检查整数类型。在 `.eval/example.json` 中把 `"units": { "type": "integer" }` 改成 `"units": { "type": "integer", "const": 27 }`，再运行最后两行。原答案仍通过，错误数量会被拒绝。真实项目的期望值应来自独立数据。

`init --example` 会保留已有示例，不会把演示数据加入回归集。用 `HEALER_BACKEND=offline pnpm exec healer doctor` 检查 Node、SQLite、配置和工作区，不会创建文件。

| 接入目标 | 下一步 |
| --- | --- |
| 运行自己的 Agent | 用 [run](#运行完整任务) 在 JSONL 数据集上验收业务状态。 |
| 在代码中判分 | 用 [evaluate 和 compare](#独立评测-api)，可注册自定义判分器。 |
| 比较实验 | 查看[逐题稳定性和成本变化](#实验与跨模型比较)。 |
| 复用项目已有的判分结果 | 导出 [JSON 检查点](#接入已有评测程序)，用 `audit` 比较两次运行。 |
| 保留现有模型 | 用 [TypeScript](#从-typescript-接入) 或 [Python](#从-python-接入) SDK 包装客户端。 |
| 实时回放或修复 | [选择推理后端](#选择推理后端)，对已保存的用例执行 `test` 或 `heal`。 |
| 应用补丁前核对业务结果 | 通过 CLI [用候选补丁跑完整任务](#用完整任务验收修复)。 |

使用 Python 录制时，另装 [Python SDK](#从-python-接入)。只用 CLI 评测无需安装 Python SDK。[GitHub Release](https://github.com/zonemeen/agent-healer/releases/tag/v0.6.0) 也提供安装包和 SHA-256 校验清单。

## 运行完整任务

安装包自带[订单示例](examples/fulfillment.py)，运行它只需 Python 3.10+ 标准库。程序模拟提交后丢失回执，再试一次。验收程序查询 SQLite 的实际提交次数，模型回复和数据库状态分开打分。

```sh
examples=node_modules/agent-healer/examples
tmp="$(mktemp -d)"
pnpm exec healer run "$examples/tasks.jsonl" --repeat 3 --out "$tmp/before.json" -- python3 "$examples/fulfillment.py"
pnpm exec healer run "$examples/tasks.jsonl" --repeat 3 --out "$tmp/after.json" -- python3 "$examples/fulfillment.py" --duplicate
pnpm exec healer compare "$tmp/before.json" "$tmp/after.json"
```

第一版通过 6/6 次，第二版通过 3/6 次。后两条命令预期返回 `1`。第二版的回复仍然正确，但获批订单被提交两次，比较会指出 `approved/commits` 退步。

[数据集](examples/tasks.jsonl)可用 JSON 数组或 `.jsonl` 文件。每行一项任务，`task_id` 唯一，`input` 可为任意 JSON 值，`expected` 至少有一个具名验收项。标识符最长 80 字符，以英文字母或数字开头，可包含字母、数字、下划线、点和短横线。

```json
{"task_id":"approved","input":{"order":"A-13","approved":true},"expected":{"commits":1}}
```

- Healer 先校验数据集，再按顺序为每次试跑启动一个新进程。标准输入只传 `{"task_id":"approved","input":{"order":"A-13","approved":true}}`。程序向标准输出写一个 JSON 对象，例如 `{"actual":{"commits":1},"usage":{"tokens":80,"cost_usd":0.002}}`。验收值从独立状态读取。缺少预期项算失败。
- 若还需检查决策，数据集可加 `decisions.reply`，包含 `agent_id`、`checks` 和可选的 `expected_tools`。程序在同名位置返回 `request`、`response` 和可选的 `protocol`。决策、业务结果和预算均通过，这次试跑才通过。
- `--timeout-ms` 默认取配置中的 `timeout_ms`，初始值 120000。超时、启动失败、非零退出、标准输出超过 8 MiB 或格式错误会中止运行，返回 `2`，不自动重试。每次试跑使用新的 `HEALER_TRACE_ID`。
- `HEALER_BACKEND=offline` 只禁用 Healer 自己的推理。`run` 仍执行指定程序，子进程继承环境，移除 `HEALER_OPENAI_API_KEY`。进程之间共享文件和外部服务。请使用可信命令、受限凭据和测试环境，由程序准备并清理业务状态。`--repeat` 会重复执行真实动作。

## 独立评测 API

`agent-healer/eval` 不需要 SQLite、模型或初始化工作区。`evaluate` 支持决策检查点、业务观测或混合数组。默认同步执行，传入 `evaluators` 时返回 Promise。下面的例子可以直接作为 ES 模块运行。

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

- 可从同一入口导入 TypeScript 类型 `Evaluator`、`Verdict`、`Evaluation` 和 `Comparison`。判分函数接收 `{task_id, name, input, expected, actual}`，同步或异步返回 `{pass, score?, reason?}`。`score` 范围为 0 到 1，`pass` 决定是否通过。缺少 `actual` 时直接失败。请勿在 `reason` 中放入敏感信息。
- 命令行通过 `--evaluator ./checks.mjs` 加载可信模块中的具名导出，如 `export function near(...)`。在 `run` 数据行加 `"evaluators":{"weight":"near"}`，在 `audit` 观测项内加 `"evaluator":"near"`。没有指定判分器时严格比较 JSON。
- `compare(before, after)` 接受原始数组或当前进程内的评测报告。自定义判分需复用同一个函数，分别执行 `evaluate`。配对信息不会写入报告 JSON。跨进程可保留原始记录并使用 `audit --against`，或使用下方实验文件。库默认使用内置预算，`{root, config}` 可显式指定工作区和预算。

## 实验与跨模型比较

`run` 和 `test` 用 `--out 新文件.json` 保存实验，已有文件不会覆盖。文件包含逐次判定、用量、模型标识、时间、可获取的 Git 提交和数据集及策略摘要，省略原始请求、答案、验收值和命令行。请使用不含隐私的标识。`test --recorded` 只能复核一次。实时 `test --repeat 3 --out run.json` 会重新请求模型。

- `--json` 中的 `summary.by_task` 给出逐题成功率，`consistent` 统计每次都通过的题目，`unstable` 列出有时通过、有时失败的题目。`usage` 按指标给出实测次数、总量、均值和 P95。`run` 测量整个子进程耗时，可由程序提供总 `tokens`、`output_tokens`、`cost_usd`、`tool_calls` 和 `steps`。`test` 按所选决策计量，不累加整条轨迹或裁判费用。只使用明确上报的美元成本，缺失用量与零分开。
- `healer compare before.json after.json --allow-model-change --max-increase tokens=20%` 允许两个具名模型比较，仍要求数据集、判分条件、策略、运行类型及重复次数一致。`run --model NAME` 将名称传给子进程的 `HEALER_MODEL`，实际选模型由程序负责。实时 `test` 使用所选后端的模型。
- `--max-increase` 每项指标可指定一次。`latency_ms` 比较 P95，其余比较均值。没有完整测量时，指定门槛会返回 `2`。基线为零时，任何正增长都超限。`audit --against` 支持相同选项，库中对应 `{allowModelChange: true, maxIncrease: {tokens: 20}}`。
- `run` 和 `test` 全通过返回 `0`，断言或预算失败返回 `1`。比较只检查新增退步，包括已失败题目上新增的违规、丢失的测量和超出涨幅限制的指标。无新增退步返回 `0`，有退步返回 `1`，无法配对或执行出错返回 `2`。

## 选择推理后端

安装、初始化、SDK 录制、`audit`、`probe` 和没有语义评分的 `test --recorded` 都无需安装或登录 Codex。SDK 沿用业务客户端的模型连接，业务程序自身的调用仍会照常发生。

| `HEALER_BACKEND` | Healer 的行为 | `doctor --live` 检查什么 |
| --- | --- | --- |
| `offline` | 禁止 Healer 调用模型。标记用例时可显式写 `flag last --contains READY -m "检查状态"`。 | 返回 `2`，提示当前模式禁用实时推理。 |
| `codex`，默认 | 使用 Codex CLI 的 ChatGPT 登录、`gpt-6.2-sol` 和 `high` 推理强度。实时调用消耗套餐额度。 | 检查本机 ChatGPT 登录。普通 `doctor` 发现缺少 CLI 或登录时只会警告。 |
| `openai` | 使用你指定的 Chat Completions 兼容服务，无需 Codex。调用可能产生费用。 | 在本地校验下方三项配置。 |

两种 `doctor` 都不发模型请求，也不验证远端是否可用。使用兼容服务时，通过密钥管理器向当前进程注入 `HEALER_OPENAI_API_KEY`。填写含版本路径的服务地址和实际可用的模型名。以下以本地服务为例。

```sh
export HEALER_BACKEND=openai
export HEALER_OPENAI_BASE_URL=http://127.0.0.1:8000/v1
export HEALER_OPENAI_MODEL=your-model
# 另通过环境变量注入 HEALER_OPENAI_API_KEY
pnpm exec healer doctor --live
```

Healer 会在地址后追加 `/chat/completions`，使用 Bearer 认证，以指定的模型覆盖录制中的模型名。远端必须使用 HTTPS，只有本机回环地址可用 HTTP。不会跟随重定向、自动切换服务商或沿用业务项目的 `OPENAI_*` 设置。请勿把密钥写进 YAML、提示词或仓库。`.eval/config.yaml` 中的 `model` 和 `effort` 只用于 Codex。

想试一次实时调用，可在新目录完成快速开始后，用 `pnpm exec healer audit .eval/example.json --save quantity -m "检查件数"` 保存用例，再运行 `pnpm exec healer test quantity --max-calls 1`。复核录制时请保留本地数据库，在 `test` 命令上加 `--recorded`。

- 实时回放支持单个非流式文本或函数调用响应。自动从反馈生成检查、语义评分、诊断和 `heal` 还要求服务支持 `response_format: {"type":"json_object"}` 并返回符合结构要求的 JSON。[兼容性测试](test/backend.test.mjs) 使用本地模拟 HTTP 服务，接入真实数据前请核实所选服务的能力。
- 带语义评分的 `test --recorded` 仍可能调用模型，`heal --recorded` 仍需实时验证。更换后端、服务地址或模型时，语义评分缓存分开计算，旧的修复审批失效。原生 `codex-text` 回放只支持 Codex 后端。

## 从源码复跑完整演示

需要 Node.js 22.19+ 和 pnpm 11.9.0。安装依赖后，演示可完全离线运行，无需模型账号或 API Key。

```sh
git clone https://github.com/zonemeen/agent-healer.git
cd agent-healer
pnpm install --frozen-lockfile
pnpm demo
```

演示会复核 4 次已归档的修复和 9 条合并用例。每次修复应显示 **3/3**，最后一行应显示 **9/9**。首次合并时通过了 8/9，人工在 Pi 的工具说明里补充了读取顺序，最后一条才通过。

如需复现最初的 Codex 实测，请先用有权访问 **`gpt-6.2-sol`、推理强度 `high`** 的 ChatGPT 账号登录 Codex CLI。下面的实时回放会消耗套餐额度，最多调用模型 10 次。

```sh
codex login status
HEALER_BACKEND=codex pnpm run replay:live
```

## 从一条轨迹到一次修复

请先选好实时推理后端。下面用[商城客服示例](examples/support.py)演示完整流程。需要 Python 3.12 和 [uv](https://docs.astral.sh/uv/)。从仓库根目录开始，命令会新建临时工作区，向客服询问现货的发货时间。示例中唯一的业务工具只读取内存中的政策表。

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
  "$HEALER_HOME/examples/support.py" '刚买了一件有库存的衣服，通常多久能寄出来？'
healer trace last
```

这个示例由 LangChain 回调负责录制，`--no-record` 用来避免代理重复记录。查看第 1 步，把预期的工具和参数保存为用例。

```sh
healer flag last --id delivery --step 1 --must-call lookup_policy \
  --args code=DELIVERY -m "询问发货时效时应查询 DELIVERY 政策。"
healer test delivery --recorded
```

打开 `.eval/cases/delivery.yaml` 检查生成结果。如果还要限制这一步只能调用一次工具，可参照[仓库里的用例](examples/verified/.eval/cases/delivery.yaml)加上 `call_count: 1`。

```yaml
checks:
  call_count: 1
  must_call:
    - tool: lookup_policy
      args: { code: DELIVERY }
```

如果实录中的决策有误，测试会返回退出码 `1`。如果客服这次已经传对了 `DELIVERY`，可以保留这条用例，以后改动时用它检查是否出现回归。确认失败时再尝试修复。

```sh
healer heal delivery --recorded
```

Healer 先用原输入重新请求模型，确认不加补丁时仍会失败。候选修复必须在三次独立试跑中全部通过，并保持历史通过项不退化，CLI 才会显示可应用的差异。确认差异符合业务要求后再执行下面的命令。

```sh
healer apply
healer test
```

最后再跑一遍上面的 `healer proxy` 命令，验证完整任务。这个例子中，政策工具应返回**付款后 48 小时内发货**，客服答复也应与它一致。单步回放只检查下一次决策，不执行工具。重新运行完整 Agent 才能检查顾客最终看到的结果。

## 用完整任务验收修复

使用 `--verify-tasks` 可以要求补丁在 `apply` 前通过业务验收。以[订单示例](examples/verified-repair/README.md)为例，测试程序同时核对提交尝试次数和 SQLite 中实际写入的订单号。

```sh
pnpm exec healer heal submit --recorded --max-calls 40 --verify-tasks tasks.jsonl -- node orders.ts
```

指定用例 ID，沿用 [`run` 的任务格式](#运行完整任务)。数据集必须包含用例的 `source.task_id`，缺省时用用例 ID。首个通过三次独立决策验证、历史检查和已有留出题的候选补丁，每项业务任务**只跑一次**。标准输入只传 `task_id` 和 `input`，测试程序从独立业务状态读取 `actual`。验收任务不参与诊断，也不会触发重试。

- 使用接入 SDK 的 Chat Completions 客户端或 Pi 扩展，沿用程序收到的 `OPENAI_BASE_URL`、`OPENAI_API_KEY` 和 `HEALER_MODEL`。网关收到的每轮消息和工具定义都要有匹配的 SDK 记录。目标 Agent 在目标任务中实际完成的请求必须包含补丁。此模式不支持原生 `codex-text` 回放。
- 每项任务独占一个临时工作目录和 `HEALER_ROOT`，内含候选补丁、有效指令、配置和空的录制数据库。请在启动时准备样例数据，相对脚本文件加载依赖。**只运行可信测试代码**。子进程和自定义判分器仍能访问其他文件、凭据与外部服务，请使用测试账号和可丢弃数据。
- `--max-calls` 由诊断、回放和网关请求共享。目标任务至少额外预留一次调用，其余轮次另计，直接访问外部接口的请求不受此限制。`--timeout-ms` 限制单次测试程序执行时间。省略 `--verify-tasks` 时，原有决策验证流程和调用次数不变。
- 进入业务验收后，`--json` 的 `data.verification` 包含 `target`、`loaded`、`trials`、`calls`。仅当补丁获批且全部指定任务通过时退出码为 `0`。补丁未获批或原问题未复现时为 `1`，输入或运行错误为 `2`。缺少业务证据算失败。
- 审阅差异后再运行 `healer apply`。它会复查审批记录、工作区、任务集、可选的 `--evaluator` 和直接指定的入口脚本（如 `node file.mjs` 或 `python3 file.py`），不会再次执行业务动作。间接依赖、环境变量和外部状态可能独立变化，变更后请重新验收。旧版本审批需重新运行 `heal`。

## 接到自己的 Agent

在按快速开始安装好 CLI 的项目中，运行下面的命令。将 `python3 my_agent.py` 替换为实际启动命令。代理将请求交给所选实时推理后端，可能产生费用。应用仍能调用真实业务工具，请先用测试环境。

```sh
pnpm exec healer proxy -- python3 my_agent.py
pnpm exec healer trace last --json
```

下文用 `healer` 简写 CLI 命令。本地依赖安装时用 `pnpm exec healer`。从源码使用时，在仓库根目录运行 `pnpm build` 和 `export PATH="$PWD/bin:$PATH"`。

| 接入方式 | 适用场景 |
| --- | --- |
| 本地代理 | OpenAI Chat Completions 客户端读取 `OPENAI_BASE_URL` 和 `OPENAI_API_KEY`。Healer 监听 `127.0.0.1`，给子进程注入临时地址和令牌。 |
| [TypeScript](examples/order.ts) 或 [Python](python/agent_healer/sdk.py) SDK | 用 `wrapOpenAI` 或 `wrap_openai` 包装非流式客户端。通过 `evalAgent` / `evalTool` 或 `eval_agent` / `eval_tool` 关联 Agent 和工具调用。直接包装时沿用客户端原有的模型连接。 |
| [LangChain / LangGraph](examples/support.py) | 使用 `callback.instrument(model)`，调用时传入 `config={"callbacks": [callback]}`，录制图节点、工具和模型步骤。 |
| [Pi](examples/pi.mjs) | 加载 `dist/pi.js`。只读示例使用临时配置，仅启用 `read` 工具。 |

如果希望 SDK 或扩展负责录制和加载规则，同时使用所选后端推理，可用 `healer proxy --no-record -- <command>`。实时代理支持 Chat Completions 的文本和函数工具，整步生成后再按 SSE 分块返回。

如果函数只有固定的必填字符串字段，Codex 适配器会先接收参数对象，再统一编码一次，保留文档中的引号与换行。带可选字段、动态字段或混合类型的工具仍使用 JSON 字符串。录制文件继续沿用 Chat Completions 格式。

默认一个子进程对应一个任务。长驻服务可单独启动 `healer proxy`，用 `X-Healer-Trace-Id` 区分任务。将上一步返回的 `X-Healer-Span-Id` 作为下一步的 `X-Healer-Parent-Span-Id`，就能关联同一任务内的前后步骤。

有些本机读取工具要求绝对路径。子进程的原始消息已包含工作区根目录时，代理只在返回给它的 `read`、`read_file`、`read_text_file` 调用中，将已声明的字符串参数 `path` 或 `file_path` 里的 `<WORKSPACE>/…` 还原成工作区路径。独立代理和写工具不做还原。宿主仍须校验文件权限。

为每次 Agent 调用保留独立的父节点，重试就能按实例分别统计。有起止时间时，同一工具、同一参数的并发失败只算一次尝试。旧录制缺少结束时间时按录制顺序判断。路径检查需要 `{path: "report.txt"}` 或 Python 的 `path="report.txt"` 等具名字段，无法从单独的位置字符串推断字段名。

### 从 TypeScript 接入

在运行时导入 SDK 的项目里，把上方的 `pnpm add -D` 改为 `pnpm add`。沿用现有的 OpenAI 客户端，示例使用 OpenAI JS 7.82.1。支持 ESM 和 CommonJS，后者可用 `const { wrapOpenAI } = require("agent-healer")`。

```ts
import OpenAI from "openai";
import { wrapOpenAI } from "agent-healer";

const client = wrapOpenAI(new OpenAI());
const { data, request_id } = await client.chat.completions.create({
  model: process.env.HEALER_MODEL!,
  messages: [{ role: "user", content: "What is the shipping policy?" }],
}).withResponse();
```

直接运行会使用客户端配置的提供商，请自行设置模型和凭据。想通过 Healer 选择后端时，用 `healer proxy --no-record -- <command>` 启动这个已包装的程序，代理会注入模型名和本地连接信息。

包装器录制非流式 Chat Completions，支持普通 `await`、`.withResponse()`、`.asResponse()` 和 `.parse()`。同一次 SDK 请求的 HTTP 重试算一步。`.asResponse()` 会先交还原始响应，副本读完后才录制。Responses 仍由原客户端处理，包装器不会录制。流式 Chat 请让代理负责录制，使用 `healer proxy -- <command>`。

### 从 Python 接入

使用 Python 3.10+。在 uv 项目里安装 [Python SDK](https://pypi.org/project/agent-healer/)，再包装现有的同步或异步 OpenAI 客户端。录制无需 Node，检查轨迹和回放使用上面的 Node CLI。

```sh
uv add "agent-healer==0.6.0"
```

```python
from agent_healer import wrap_openai

client = wrap_openai(existing_client)
```

在同一工作目录用 `client.chat.completions.create(...)` 发起非流式请求，然后运行 `pnpm exec healer trace last`。如果两边的工作目录不同，可用 `HEALER_ROOT` 指向同一个已存在的测试目录。

### 接入已有评测程序

如果项目已经能核对交付文件、执行结果或浏览器状态，可以直接导出 [JSON 检查点](examples/checkpoints.json)。在仓库根目录执行 `pnpm build` 后，用一个临时目录试跑合成的装箱示例。

```sh
repo="$PWD"
cd "$(mktemp -d)"
"$repo/bin/healer" audit "$repo/examples/checkpoints.json" --json
"$repo/bin/healer" audit "$repo/examples/checkpoints.json" --save packing-1 -m "件数必须是数字"
"$repo/bin/healer" test packing-1 --recorded
```

三条命令都应返回退出码 `1`。第一条回答算对了件数，但写成了字符串。第二条回答符合整数要求，却把每箱 9 件、共 3 箱算成了 28 件。原项目提供整项任务的 `task_passed`，Healer 独立判断每一步的 `pass`。任一失败返回 `1`，输入错误返回 `2`。相同 `task_id` 只算一项任务。

- 若运行器规定可用工具，在检查点顶层添加 `expected_tools`。例如 `["read", "write"]` 要求恰好这两项，顺序不限。检查条件中的工具名也按这份清单校验。工具缺失或多出时返回 `stage: "setup"` 和退出码 `1`，跳过该条决策评分。先修正宿主配置并重新录制，再保存用例。
- 每个检查点使用唯一 ID，附带原始请求、回答和独立于回答制定的检查条件。离线审查不使用语义裁判，也不调用模型。默认只读，只有指定 `--save ID -m "原因"` 才会初始化工作区并保存该条脱敏用例及录制。若脱敏改变判定，保存会中止。请先用彼此可区分的合成数据替换敏感内容，并妥善保管原文件。
- 对原生 Codex CLI 文本生成，按示例设置 `replay: "codex-text"`。请求中只包含模型、推理强度、完整系统指令和用户输入两段文本。该模式不接受工具、多媒体或额外回复格式。其他模型和强度可以离线审查，原生实时复测只接受 `gpt-6.2-sol` 和 `high`。普通聊天请求可省略 `replay`。
- 逐条保存希望覆盖的不同问法。同一 Agent、同一任务 ID、检查条件相同且原本未通过的用例，在修复时每条都要独立跑过 3 次。已经通过的用例继续防回退。采纳改动前仍需回原项目重跑完整业务流程。

### 检查断言能否识别错误

在已构建的仓库根目录执行 `./bin/healer probe examples/checkpoints.json`。`packing-1` 原本就未通过，跳过。`packing-2` 删除必填字段时失败，只增加 JSON 空白时通过，把数量从 28 改成 29 也通过。这说明原检查只约束了类型，需要业务方独立核对实际数量。

`probe` 读取与 `audit` 相同的格式和本地规则，只对通过的决策做单点改动。`--json` 将明确违规、格式变化和待复核项分为 `contract`、`format`、`review`。例如对首个工具调用参数或 JSON 回复，分别尝试改一个字符串、一个数字和一个布尔值。重复调用、撤回答案等仍被接受时应回查业务依据。原任务的结果不会转给变体。

命令不调用模型或工具，不创建工作区，也不保存用例。退出码 `0` 表示诊断完成，`2` 表示输入或配置错误。用 `audit` 判断原任务是否通过。

### 比较两版的业务结果

从项目的查询结果、交付文件或操作日志中读取实际值，用独立来源确定预期值。把下面的结果记录和决策检查点放进同一个 JSON 数组，也可以只提交结果记录。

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

在仓库根目录执行 `pnpm build` 后，比较[候选版](examples/outcomes-after.json)和[基线版](examples/outcomes-before.json)。

```sh
./bin/healer audit examples/outcomes-after.json --against examples/outcomes-before.json
```

两版都是 1/2 项通过。新版算对了 `packing/units`，却在审批前发了货，`packing/events` 退步，命令返回 `1`。加上 `--against` 时，`0` 只表示没有新增失败。要求全部通过时，去掉这个选项。输入错误或两版无法配对返回 `2`。

- 同一份记录里，只让同一次运行、同一路径的决策和业务结果共用 `task_id`。不同路径分配不同的 ID。任务的所有结果项和已有的 `task_passed` 都通过才算成功，决策另行计分。
- 同一任务内，结果项的名字必须唯一。严格比较 JSON 类型、值和数组顺序。缺失 `actual` 即失败，即使预期为 `null` 也一样。超出 JavaScript 安全整数范围的值，两边都用字符串表示。
- 两版要保持 ID、Agent、用户输入、采样设置、工具参数约束（含 `strict`）、检查条件和预期值一致。默认要求模型一致，指定 `--allow-model-change` 可比较不同的具名模型。允许调整指令、工具说明和中间执行结果。只提供结果记录时，可加入 `input` 供配对校验，省略时由原项目保证输入一致。
- 在 `--json` 中，`data` 列出决策，`summary` 汇总得分及分歧。`comparison.improved` 和 `comparison.regressed` 下的 `issues` 按规则列出变化，例如原已失败的决策又新增 `job/outside/edit`。因配置错误跳过的普通检查不计变化。`usage` 列出新增或丢失的用量记录，如 `job/tokens`。零是有效测量值，丢失记录算退步。报告和保存的用例都不复制结果项的实际值和预期值。

**其他录制格式**　检查点可设置 `protocol: "responses"` 或 `protocol: "anthropic"`，传入 [OpenAI Responses 或 Anthropic Messages 的原始请求与完整响应](test/recordings.test.mjs)。仅离线核对文本和函数调用，历史需要随请求提供。流式请求请先收齐最终响应。暂不支持多媒体、服务端隐藏历史、平台内置工具、原协议重放或 `--save`。无需登录这些平台。

[提交示例](examples/submission.mjs)从合成提交记录按分支和操作 ID 计数。同样发起两次尝试，安全重试只提交一次，重复写入会产生两次提交。在仓库根目录运行以下命令，最后一条应返回 `1`，报告 `order-7-primary/commits` 退步。将 `duplicate` 换成 `unavailable` 可检查缺少回读的情况。

```sh
tmp="$(mktemp -d)"
pnpm --silent exec node examples/submission.mjs retry > "$tmp/before.json"
pnpm --silent exec node examples/submission.mjs duplicate > "$tmp/after.json"
HEALER_ROOT="$tmp" ./bin/healer audit "$tmp/after.json" --against "$tmp/before.json"
```

### 在 GitHub Actions 中拦截退步

将 [示例工作流](examples/agent-checks.yml) 复制到业务仓库的 `.github/workflows/agent-checks.yml`，提交安装后的 `package.json` 和 `pnpm-lock.yaml`。用测试程序导出不含敏感信息的 `checkpoints.json`。也可以先复制[最小示例](examples/quickstart.json)验证流程。工作流不需要模型密钥。

`audit` 在任何断言失败时拦截合并检查。只想拦截新增退步时，将最后一行改为 `pnpm exec healer audit checkpoints.json --against baseline.json`。两份记录需使用同一组输入、标识和预期。请将原始数据库保留在本地。

## 常用命令

| 命令 | 用途 |
| --- | --- |
| `healer doctor [--live]` | 检查所选后端的本地条件。加 `--live` 时要求已配置实时推理后端。 |
| `healer init [--example]` | 初始化工作区。可选生成 `.eval/example.json`，保留已有文件。 |
| `healer probe checkpoints.json` | 离线试改通过的决策，找出需要复核的断言。 |
| `healer audit checkpoints.json` | 离线复核已有决策。加 `--save ID -m "原因"` 保存指定用例。 |
| `healer run tasks.jsonl --out run.json -- python3 worker.py` | 运行完整任务并核对业务结果。 |
| `healer compare before.json after.json` | 比较两份实验中的逐题变化和用量。 |
| `healer audit new.json --against old.json` | 离线配对两版结果，有任一新增退步就返回失败。 |
| `healer trace last --json` | 查看脱敏轨迹。多任务共用工作区时，可把 `last` 换成具体的轨迹 ID。 |
| `healer flag last -m "反馈"` | 根据反馈生成用例。有歧义时，用 `--step 2` 或 `--agent NAME` 指定范围。 |
| `healer test [case_id]` | 请求单条或全套用例的新决策。`--recorded` 复核本机原始录制，语义判分仍可能调用模型。 |
| `healer test --smoke` | 运行快速检查。自动标记时每类最多两条，合计最多 15 条。 |
| `healer test delivery --repeat 3` | 独立请求模型三次，若有语义检查则每次重新判分，全部通过才成功。 |
| `healer heal [case_id]` | 每次尝试修复一个能复现的失败。`--recorded` 用本地录制建立基线，验证阶段仍会实时调用模型。 |
| `healer heal <case_id> --verify-tasks tasks.jsonl -- <command>` | 目标 Agent 加载候选补丁且全部指定任务通过才允许应用。支持 `--evaluator`、`--timeout-ms` 和 `--json`。 |
| `healer apply` | 确认输入没有变化后，写入最近一次验证通过的补丁。Git 提交由你自行决定。 |
| `healer calibrate delivery --flip -m "纠正说明"` | 仅当新规则能改变原始录制的判定时才覆盖用例。安全或预算检查失败不能通过这种方式翻转。 |

`healer test` 退出码 `0` 表示全部通过，`1` 表示断言失败，`2` 表示配置、数据或模型调用错误。`proxy` 透传子进程退出码。评测命令加 `--json` 可查看结构化结果和用量。

### 如何判断修复有效

1. Healer 先检查预算、重复报错、禁止的操作和工具参数格式，再核对工具名、参数类型和值、调用顺序、指定文本和 JSON 输出。语义判分要给出步骤 ID，判通过时还必须引用本次回答或本轮发出的工具调用。之前的工具回执只作参考。
2. 实时 `test` 和 `heal` 使用相同的回放输入。本地录制精简后能与 YAML 请求完全匹配时，自动恢复被省略的脱敏前文（`context: restored`）。其余情况使用 YAML 请求（`context: slice`），保留人工编辑。旧版绑定提示词还需精确匹配原文或完整段落前缀才能恢复。未加补丁的目标已经能通过时，不生成修复。
3. Healer 最多尝试两轮，候选修改可以是提示词、工具说明或由关键词触发的 Skill。遇到运行时问题会给出代码修改建议。补丁必须连续通过三次独立目标试跑，并在回放中保持历史通过项不退化。状态为 `verified` 时仍可能存在其他旧失败，可查看 `heal --json` 的 `remaining` 字段。
4. 用 `healer flag last --holdout -m "原因"`、`healer audit file.json --save ID --holdout -m "原因"` 或 YAML 的 `tier: holdout` 预留一组独立输入。改动前后都按实际发给模型的内容检查留出题是否重复。诊断和重试时看不到这些题。首个通过开发用例的候选方案才会在每道留出题上独立试跑一次。任一失败就结束，不生成差异或可应用的改动。全量 `healer test` 包含留出题，`--smoke` 跳过它们。
5. 模型进程异常退出时，即使已返回回答也不能通过验证。验证规则版本、有效配置、用例或回放输入变动，或新通过的用例会被破坏时，需重新运行 `heal`。`apply` 写入前会再次检查这些条件。

多轮录制以及父节点为 Agent 的单轮录制，按实际录到的模型调用计步。独立决策从消息历史估算步数。即使步数已知，缺少 token 或延迟统计仍可能限制报告的验证范围。

同一个工具既写计划又写成品时，可以在 YAML 里限定后一个动作。例如 `must_call_before: {tool: read, before_tool: patch, before_args_match: "Add File: outputs/"}` 允许先写计划，新增成品文件前仍须读取成功。这里匹配序列化参数中的字面子串，文件权限由宿主负责。

可以显式指定 `--must-call read --args VERSION --before edit`、`--forbid write`、`--contains TEXT` 或多次 `--rubric QUESTION`。顺序检查要求后续动作之前已经收到前置工具成功的回执，同轮并行请求不能证明先后。请复核 YAML 中退回到 `args_match` 的子串匹配。用 `args` 指定字段类型和值，用 `args_schema` 校验工具参数，用 `output_schema` 校验 JSON 回复。

## 数据和模型用量

- **本地文件**　`.eval/config.yaml` 保存预算、禁用工具和提示词映射。分享前请复查 `.eval/cases/`、`.eval/tool-overrides.yaml`、`.eval/rules/` 和 `.eval/skills/`。`.eval/local.db` 及其 SQLite 辅助文件可能保存原始请求、响应与补丁证据，请勿提交或转发。
- **提示词改动**　可用 `bindPrompt("orders", "system.md")` 或 `bind_prompt("orders", "system.md")` 绑定工作区内的 `.md` 或 `.txt` 文件，不支持符号链接。独立规则、工具说明和 [Skill](examples/skills/pi/rule-a48ba4a30e/SKILL.md) 需要代理、包装器或扩展继续加载。Skill 可指定 1 到 5 个触发短语，按最后一条用户消息做不区分大小写的字面匹配。
- **在线请求**　消息、历史工具回执、工具定义和相关诊断证据可能发往所选后端。系统会尝试遮盖常见密钥、个人信息和本机路径，仍有遗漏或改变模型决策的可能。请使用测试数据和受限权限。真实 Agent 会执行工具，可能改变业务状态。
- **回放上下文**　恢复早先消息和工具回执不会增加调用次数，可能增加输入 token。文件、图片和音频附件会被省略。如只希望回放已保存的对话，请把审阅过的 YAML 和所需指令文件复制到不含录制数据库的新工作区。
- **调用上限**　每条命令默认最多调用模型 32 次，可用 `--max-calls N` 调整。共 `N` 条用例，其中 `H` 条留出，首轮成功修复至少需要 `2N − H + 3` 次实时调用，使用录制基线时至少需要 `N + 4` 次。开发用例中同一目标每多一种未通过的问法，每轮需再调用 2 次。额外对照、语义判分和重试另计。

## 实际测了什么

| 测试轮次 | 结果 |
| --- | --- |
| [双模型实测](docs/validation-paired.md) | 38 次现场试跑，修正零售判分后业务通过 **31/38**，决策与业务同时通过 **28/38**。另做 240 次航空工具对照，复核 5 条电信历史轨迹。[离线测试](test/paired.test.mjs) |
| [v0.6.0 修复验收](docs/validation-v0.6.0.md) | 12 个离线场景中额外拦截 **5** 个错误补丁，保留全部 **4** 个正确补丁。三个真实 Agent 的业务任务从 **15/30** 提升到候选验收 **30/30**。另一次故障对照拦下已取消的投递。[离线复核](test/repair-evidence.test.mjs) |
| [v0.5.0 真实项目验证](docs/validation-v0.5.0.md) | 6 个项目中，指定决策通过 **27/27**，业务验收通过 **22/27**。[离线测试](test/validation.test.mjs)可复核审批拒绝后仍模拟删除、包版本被误判为邮箱等问题。 |
| [后端测试](test/backend.test.mjs) | 在清空可执行文件搜索路径的环境中，验证离线录制、本地 Chat Completions 端点、函数调用、语义判分、修复和异常处理。 |
| [首轮验收](docs/validation-v0.1.1.md) | 涵盖 Pi、LangChain、TypeScript 订单助手、PydanticAI 等 6 组，17 个完整任务和 3 个独立节点场景全部通过。[逐项证据](docs/verification-v0.1.1.json) |
| [扩展实测](docs/expanded-validation.md) | 8 组场景首轮业务断言通过 **59/68**。6 个中文航空客服问题和 3 个审批流程失败。在隔离目录调整后重跑这两组，业务断言通过 **19/19**。其余 49 题保留首轮结果。 |
| [追加核验](docs/expanded-evidence.json) | 每组选 1 个代表场景，各跑 3 次，共 24/24 通过。12 条生成的 SQL 分别在 10 组数据上执行，120/120 与独立计算结果一致。 |
| [离线对比测试](test/expanded.test.mjs) | 复核 68 道历史题的 283 项业务结果。反向对比准确识别全部 9 项任务退步，模型调用为零。 |

审批流程暂停时，运行时仍会发出 `agent.error`。有些场景的模型决策通过了，实际流程却失败了。因此，审批要检查动作日志，文件编辑要检查落盘内容，数据库查询要比对实际结果。

[68 题对照表](docs/expanded-scenarios.csv) · [9 条回放用例](examples/verified/.eval/cases) · [首轮复跑说明](test/live/README.md) · [扩展复跑说明](test/live/expanded/README.md)

部分实时场景需要另行准备对应项目的源码。离线测试仅依赖仓库中已有的测试数据。

## 开发检查

从源码安装依赖后，在仓库根目录运行以下命令。Python 测试需要 Python 3.10+ 和 PyYAML 6+，并依赖 `pnpm build` 或 `pnpm test` 生成的 CLI。

```sh
pnpm check
pnpm test
pnpm run test:python
pnpm demo
```

## 许可证

Agent Healer 采用 [MIT 许可证](LICENSE)，允许商用、修改和分发。请在软件的所有副本或实质性部分中保留版权声明和许可声明。
