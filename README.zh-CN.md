# Agent Healer

[English](README.md) · **简体中文**

把 Agent 做错的一步变成回归测试。Agent Healer 录制一次运行，把你标记的决策保存为 YAML 用例，再用这条用例和历史通过项验证修复建议。你可以先看差异，再决定是否写入项目。

比如顾客问现货多久能发出，客服调对了 `lookup_policy`，却传错了政策码。[一条用例](examples/verified/.eval/cases/delivery.yaml)就能要求它传入 `code=DELIVERY`。具体发货时限仍由工具返回，以后政策变了，这条测试也能继续用。

## 先跑离线演示

需要 Node.js 22.19+ 和 pnpm 11.9.0。安装依赖后，演示可完全离线运行，无需模型账号或 API Key。

```sh
git clone https://github.com/zonemeen/agent-healer.git
cd agent-healer
pnpm install --frozen-lockfile
pnpm demo
```

演示会复核 4 次已归档的修复和 9 条合并用例。每次修复应显示 **3/3**，最后一行应显示 **9/9**。首次合并时通过了 8/9，人工在 Pi 的工具说明里补充了读取顺序，最后一条才通过。

如需重新请求模型，请先用有权访问 **`gpt-6.2-sol`、推理强度 `high`** 的 ChatGPT 账号登录 Codex CLI。下面的实时回放会消耗套餐额度，最多调用模型 10 次。

```sh
codex login status
pnpm run replay:live
```

## 从一条轨迹到一次修复

下面用[商城客服示例](examples/support.py)演示完整流程。需要 Python 3.12 和 [uv](https://docs.astral.sh/uv/)。从仓库根目录开始，命令会新建临时工作区，向客服询问现货的发货时间。示例中唯一的业务工具只读取内存中的政策表。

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

## 接到自己的 Agent

在本仓库运行 `pnpm build` 和 `export PATH="$PWD/bin:$PATH"`。然后进入被测项目根目录，把 `python3 my_agent.py` 换成自己的启动命令。

```sh
healer init
healer proxy -- python3 my_agent.py
healer trace last --json
```

| 接入方式 | 适用场景 |
| --- | --- |
| 本地代理 | OpenAI Chat Completions 客户端读取 `OPENAI_BASE_URL` 和 `OPENAI_API_KEY`。Healer 监听 `127.0.0.1`，给子进程注入临时地址和令牌。 |
| [TypeScript](examples/order.ts) 或 [Python](python/agent_healer/sdk.py) SDK | 用 `wrapOpenAI` 或 `wrap_openai` 包装非流式客户端。通过 `evalAgent` / `evalTool` 或 `eval_agent` / `eval_tool` 关联 Agent 和工具调用。直接包装时沿用客户端原有的模型连接。 |
| [LangChain / LangGraph](examples/support.py) | 使用 `callback.instrument(model)`，调用时传入 `config={"callbacks": [callback]}`，录制图节点、工具和模型步骤。 |
| [Pi](examples/pi.mjs) | 加载 `dist/pi.js`。只读示例使用临时配置，仅启用 `read` 工具。 |

如果希望 SDK 或扩展负责录制和加载规则，同时由 Codex 推理，可用 `healer proxy --no-record -- <command>`。代理支持文本和函数工具，整步生成后再按 SSE 分块返回。目前不支持原生 Responses、Anthropic 协议和多模态输入。

默认一个子进程对应一个任务。长驻服务可单独启动 `healer proxy`，用 `X-Healer-Trace-Id` 区分任务。将上一步返回的 `X-Healer-Span-Id` 作为下一步的 `X-Healer-Parent-Span-Id`，就能关联同一任务内的前后步骤。

## 常用命令

| 命令 | 用途 |
| --- | --- |
| `healer trace last --json` | 查看脱敏轨迹。多任务共用工作区时，可把 `last` 换成具体的轨迹 ID。 |
| `healer flag last -m "反馈"` | 根据反馈生成用例。有歧义时，用 `--step 2` 或 `--agent NAME` 指定范围。 |
| `healer test [case_id]` | 请求单条或全套用例的新决策。`--recorded` 复核本机原始录制，语义判分仍可能调用模型。 |
| `healer test --smoke` | 运行快速检查。自动标记时每类最多两条，合计最多 15 条。 |
| `healer test delivery --repeat 3` | 独立请求模型三次，全部通过才成功。 |
| `healer heal [case_id]` | 每次尝试修复一个能复现的失败。`--recorded` 用本地录制建立基线，验证阶段仍会实时调用模型。 |
| `healer apply` | 确认输入没有变化后，写入最近一次验证通过的补丁。Git 提交由你自行决定。 |
| `healer calibrate delivery --flip -m "纠正说明"` | 仅当新规则能改变原始录制的判定时才覆盖用例。安全或预算检查失败不能通过这种方式翻转。 |

`healer test` 退出码 `0` 表示全部通过，`1` 表示断言失败，`2` 表示配置、数据或模型调用错误。`proxy` 透传子进程退出码。评测命令加 `--json` 可查看结构化结果和用量。

### 如何判断修复有效

1. Healer 先检查预算、重复报错、禁止的操作和工具参数格式，再核对工具名、参数类型和值、调用顺序、指定文本和 JSON 输出。需要语义判分时，裁判必须逐条提供结论、步骤 ID 和原文引用。
2. `heal` 先在没有补丁的情况下复现失败。若精简输入已经能通过，可从匹配的本地轨迹恢复脱敏前文再试。仍无法复现就清空待应用补丁。
3. Healer 最多尝试两轮，候选修改可以是提示词、工具说明或由关键词触发的 Skill。遇到运行时问题会给出代码修改建议。补丁必须连续通过三次独立目标试跑，并在回放中保持历史通过项不退化。状态为 `verified` 时仍可能存在其他旧失败，可查看 `heal --json` 的 `remaining` 字段。

可以显式指定 `--must-call read --args VERSION --before edit`、`--forbid write`、`--contains TEXT` 或多次 `--rubric QUESTION`。顺序检查要求后续动作之前已经收到前置工具成功的回执，同轮并行请求不能证明先后。请复核 YAML 中退回到 `args_match` 的子串匹配。用 `args` 指定字段类型和值，用 `args_schema` 校验工具参数，用 `output_schema` 校验 JSON 回复。

## 数据和模型用量

- **本地文件**　`.eval/config.yaml` 保存预算、禁用工具和提示词映射。分享前请复查 `.eval/cases/`、`.eval/tool-overrides.yaml`、`.eval/rules/` 和 `.eval/skills/`。`.eval/local.db` 及其 SQLite 辅助文件可能保存原始请求、响应与补丁证据，请勿提交或转发。
- **提示词改动**　可用 `bindPrompt("orders", "system.md")` 或 `bind_prompt("orders", "system.md")` 绑定工作区内的 `.md` 或 `.txt` 文件，不支持符号链接。独立规则、工具说明和 [Skill](examples/skills/pi/rule-a48ba4a30e/SKILL.md) 需要代理、包装器或扩展继续加载。Skill 可指定 1 到 5 个触发短语，按最后一条用户消息做不区分大小写的字面匹配。
- **在线请求**　Healer 通过 `codex exec` 使用本机 ChatGPT 登录。消息、历史工具回执、工具定义和相关诊断证据可能发往模型服务。系统会尝试遮盖常见密钥、个人信息和本机路径，仍有遗漏或改变模型决策的可能。请使用测试数据和受限权限。真实 Agent 会执行工具，可能改变业务状态。
- **调用上限**　每条命令默认最多调用模型 32 次，可用 `--max-calls N` 调整。共 `N` 条用例时，首轮成功修复至少需要 `2N + 3` 次实时调用，使用录制基线时至少需要 `N + 4` 次。恢复上下文、语义判分和重试另计。

## 实际测了什么

| 测试轮次 | 结果 |
| --- | --- |
| [首轮验收](docs/validation-v0.1.1.md) | 涵盖 Pi、LangChain、TypeScript 订单助手、PydanticAI 等 6 组，17 个完整任务和 3 个独立节点场景全部通过。[逐项证据](docs/verification-v0.1.1.json) |
| [扩展实测](docs/expanded-validation.md) | 8 组场景首轮业务断言通过 **59/68**。6 个中文航空客服问题和 3 个审批流程失败。在隔离目录调整后重跑这两组，业务断言通过 **19/19**。其余 49 题保留首轮结果。 |
| [追加核验](docs/expanded-evidence.json) | 每组选 1 个代表场景，各跑 3 次，共 24/24 通过。12 条生成的 SQL 分别在 10 组数据上执行，120/120 与独立计算结果一致。 |

审批流程暂停时，运行时仍会发出 `agent.error`。有些场景的模型决策通过了，实际流程却失败了。因此，审批要检查动作日志，文件编辑要检查落盘内容，数据库查询要比对实际结果。

[68 题对照表](docs/expanded-scenarios.csv) · [9 条回放用例](examples/verified/.eval/cases) · [首轮复跑说明](test/live/README.md) · [扩展复跑说明](test/live/expanded/README.md)

部分实时场景需要另行准备对应项目的源码。离线测试仅依赖仓库中已有的测试数据。

## 开发检查

按首页步骤安装依赖后，在仓库根目录运行以下命令。Python 测试需要 Python 3.10+ 和 PyYAML 6+，并依赖 `pnpm build` 或 `pnpm test` 生成的 CLI。

```sh
pnpm check
pnpm test
pnpm run test:python
pnpm demo
```

## 许可证

Agent Healer 采用 [MIT 许可证](LICENSE)，允许商用、修改和分发。请在软件的所有副本或实质性部分中保留版权声明和许可声明。
