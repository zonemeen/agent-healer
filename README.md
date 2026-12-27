# Agent Healer

从一次 Agent 运行中提取一个出错的决策，生成可复查的 YAML 用例。修复建议必须让目标用例连续通过 3 次，并保持历史通过项不退化，才能用 `healer apply` 写入项目。

v0.1.1 用一个 TypeScript CLI、Node 内置 SQLite 和薄 Python SDK 完成整个流程。所有新推理使用本机已登录的 Codex 套餐，固定为 **gpt-6.2-sol / high**。无需另配模型 API Key，也不改全局 Codex 配置。

## 扩展实测

新增 8 组、68 个独立场景，首轮业务通过 **59/68**。6 个中文客服问题和 3 个审批流程失败。两组在隔离目录修正后，重跑全部 19 题，业务断言 **19/19**。审批运行时仍会发出错误事件。另将 12 条 SQL 在 10 组新数据上交叉执行，120/120 通过。

本次也修复了 Healer 对 JSON Schema Draft 2020-12 工具声明的误判。单步决策通过时仍要检查真实业务状态，例如拒绝审批后是否真的没有执行动作。

[扩展验收报告](docs/expanded-validation.md) · [68 题对照表](docs/expanded-scenarios.csv) · [逐次证据](docs/expanded-evidence.json) · [离线复核与真实复跑](test/live/expanded/README.md)

## 上一轮的 6 类 Agent 与离线演示

需要 Node.js 22.19+ 和 pnpm 11.9.0。首次从源码安装后可直接复核实测记录。

```sh
pnpm install --frozen-lockfile
pnpm demo
```

`pnpm demo` 不调用模型。它用当前判分代码复核已归档的失败决策、补丁试跑、历史用例和裁判引用。要重新请求模型，先确认 `codex login status` 显示 ChatGPT 登录，再运行 `pnpm run replay:live`。后者会使用套餐额度，最多调用 10 次。

上一轮用 6 类 Agent 核查了 **17 个完整任务和 3 个 Muxu 节点场景**，全部通过。9 道单步回放最初通过 8 道。Pi 同轮读取了入口配置和默认配置，人工把“第一轮只读入口”补进该项目的工具描述后，目标重放 3/3，全套 9/9。两组存档正例各 9/9，9 个定向反例都被拒绝。

| 对象 | 核查内容 | 最终结果 |
| --- | --- | --- |
| Pi 1.7.0 | 原题、同义问法、内部端口与更换文件 | 6/6，正确区分 9443 和 8080，换文件后为 17443 和 3000 |
| LangChain / LangGraph 客服 | 退货条件、拆封商品、两种不提示业务码的发货问题 | 4/4，工具实际返回政策，发货为付款后 48 小时内 |
| TypeScript 订单循环 | 查询、改写与不存在的订单 | 3/3，保留标识和真实进度，A-130 未找到 |
| PydanticAI 官方银行示例 | 两组 SQLite 客户和金额 | 2/2，姓名、币种和金额正确，未请求停卡 |
| Evidence Gate | 当前构建有无回滚证据 | 2/2，正确通过或拒绝，摘录来自当前构建 |
| Muxu | 两次换页与一次目标不明的删除请求 | 3/3，核对页序、逐页哈希和追问，未运行渲染与导出 |

[验收报告与失败记录](docs/validation-v0.1.1.md) · [逐项证据](docs/verification-v0.1.1.json) · [9 道可移植用例](examples/verified/.eval/cases)

## 接到自己的项目

在本仓库执行 `pnpm build`，然后在**被测 Agent 项目根目录**使用 CLI。下面用环境变量指向已构建的本地命令，不需要全局安装。

```sh
H="$HOME/Desktop/开源项目/agent-healer"
export PATH="$H/bin:$PATH"
healer init
healer proxy -- python3 my_agent.py
healer trace last
healer flag last -m "改配置前没先读 config.schema.json，直接猜字段名" --id config-order
healer test config-order --recorded
healer heal config-order --recorded
```

`test` 抓到问题会返回 1。查看终端 Diff，确认规则符合业务要求后执行 `healer apply`。再跑一次原 Agent 检查最终效果，用 `healer test` 跑所有用例。第一次没有历史用例时，报告会注明没有可对比的通过项。

- **代理接入**适用于遵循 `OPENAI_BASE_URL` 和 `OPENAI_API_KEY` 的 OpenAI Chat Completions 客户端。代理只监听 `127.0.0.1`，给子进程注入临时地址和访问令牌。单独运行 `healer proxy` 会打印用于手动接入的地址和临时令牌。
- **任务边界**默认一个子进程对应一次任务。长驻代理可用请求头 `X-Healer-Trace-Id` 标明任务，用 `X-Healer-Parent-Span-Id` 指向同任务的已有步骤。响应头返回任务 ID 和 `X-Healer-Span-Id`。匿名请求各自独立，裸 SDK 调用也默认独立。用 Agent 装饰器包住完整任务可把多次调用归到一起。
- **直接接入**时可用 `wrapOpenAI`、`wrap_openai`、`@evalAgent`、`@evalTool`、`@eval_agent` 和 `@eval_tool`。包装器记录所在客户端的请求，单独使用时沿用该客户端原来的模型连接。要让被测 Agent 同样使用 Sol high，请配合 `healer proxy --no-record -- ...`，由 SDK 或扩展负责录制和注入规则。
- **Pi** 的扩展入口是 `dist/pi.js`。[只读启动示例](examples/pi.mjs) 会创建临时模型配置、禁用自动发现和 MCP，只启用 `read`。它不触碰日常 Pi 配置。
- **LangChain / LangGraph** 用 `HealerCallback.instrument(model)` 接入 ChatOpenAI，并在调用时传入 `config={"callbacks": [callback]}`。回调记录图节点、工具和模型调用。[客服示例](examples/support.py) 使用真正的 `create_agent` 和一个本地政策工具。

[从零复现六组测试](test/live/README.md) 包含安装命令、样例数据和重跑步骤。

## 日常命令

| 命令 | 用途 |
| --- | --- |
| `healer trace last --json` | 查看脱敏的最近轨迹，也可以指定 trace ID |
| `healer flag last -m "反馈"` | 按轨迹中的模型步骤定位，重复工具调用有歧义时列出候选。可用 `--step 2` 或 `--agent NAME` 限定范围 |
| `healer test [用例名]` | 重新请求下一步决策。`--recorded` 对原始决策判分，语义项仍可能调用裁判 |
| `healer test --smoke` | 每个规则类别最多两条，共最多 15 条自动标记用例 |
| `healer test 用例名 --repeat 3` | 三次独立推理，全部通过才成功 |
| `healer heal [用例名]` | 默认实时建立基线，一次修一个失败。`--recorded` 可使用本地原始录制建立基线 |
| `healer apply` | 只写入最近一次验证通过且未过期的补丁，不自动提交 |
| `healer calibrate 用例名 --flip -m "纠正说明"` | 用原始录制确认新规则确实改变判定才覆盖 YAML。过程红线不能翻转 |

当反馈里有明确工具、参数或文本时，可直接给 `flag` 加 `--must-call read --args VERSION`、`--before edit`、`--forbid write`、`--contains 文本` 或多次 `--rubric 问题`。没有明确规则时，Sol 会把一句话编译为工具约束、文本检查或语义清单。建议在合入前审阅生成的 YAML。

```yaml
checks:
  call_count: 1
  must_call:
    - tool: lookup_policy
      args: { code: DELIVERY }
```

`flag` 能从工具契约确定字段和类型时优先生成 `args`，也可显式指定 `--args code=DELIVERY`。字段不明确时保留兼容的 `args_match` 字面子串，需人工复核。路径比较接受相对前缀 `./`，不折叠 `..`。可手工指定 `call_count` 限定该步总调用数，用 `args_schema` 校验工具参数，用 `output_schema` 校验直接输出的 JSON。

`must_call_before` 要求后续动作之前能看到前置工具的成功回执。同轮并行不保证先后。下一步只请求读取可以通过这一步检查，是否真的读到内容要看工具返回。

## 如何决定能不能改

1. 校验步数、Token 与时延、重复报错、危险命令、越界写入、禁用工具和参数 Schema。未通过时直接终止判分。
2. 校验当前决策的工具集合、先后顺序、参数、文本和 JSON Schema。
3. 仅在存在语义清单时，请模型逐条返回 Yes / No、对应的 `span_id` 和原文引用。引用须出现在当前决策或工具回执中，用户问题本身不能作证。普通判分只复用相同证据和问题的全通过结果。
4. `heal` 会在不加补丁的输入上复现失败。即使指定 `--recorded`，目标仍要做实时对照。切片已通过时，若有匹配的原始记录且未手改切片，会恢复脱敏前文再试。没有复现就清空待应用补丁。
5. 确认失败后固定该输入，选择提示词、工具描述、按关键词加载的 Skill，或给出执行框架的修改建议。每轮先验证目标 3 次，绕过裁判缓存，再重放其余用例。最多尝试两轮。验证失败、历史退化或文件发生变化时拒绝应用。

`test --recorded` 从本地轨迹检查已记录步骤、累计 Token、模型首尾之间的墙钟时间、历史禁调与重复报错。多轮且用量齐全时标为 `recorded-trace`，单步或用量不全标为 `decision`。录制中断会报告失败。新推理只验证单步，不执行工具。两类检查都不能代替业务终态核验。

`heal --json` 分别报告实时对照 `reproduction`、恢复上下文前的 `slice_control`、受保护历史 `protected` 与剩余失败 `remaining`。调换 `tier` 不会清除历史通过标记。`verified` 表示目标三次通过且受保护历史无新增失败，可能仍有既有失败。上线前应独立运行全套 `test` 和项目验收。

## 文件和限制

- `.eval/config.yaml` 保存模型、预算、禁用工具和提示词映射。用 `bindPrompt("orders", "system.md")` 或 `bind_prompt("orders", "system.md")` 绑定当前 Agent 的文件。只支持工作区内非符号链接的 `.md`、`.txt` 文件。
- `.eval/cases/*.yaml`、`.eval/tool-overrides.yaml`、`.eval/rules/`、`.eval/skills/` 是可审阅资产。无法匹配已绑定的提示词时，会生成独立规则文件。工具和 Skill 规则依赖代理、扩展或包装器继续加载。Skill 的 `trigger` 可用字符串或 1 到 5 个短语的数组，按最后一条用户消息的正文做不区分大小写的字面匹配。见[独立 Skill 示例](examples/skills/pi/rule-a48ba4a30e/SKILL.md)。问法变化多的业务约定更适合写成工具描述里的条件。
- `.eval/local.db` 保存完整请求、响应、父子关系、判分缓存和补丁证据。它和 SQLite 辅助文件默认被 Git 忽略。原始录制可能含敏感信息，勿提交或转发。导出时会替换常见密钥、邮箱、手机号和本机目录，仍需人工复查。
- 通过本地代理实录时，消息正文、历史工具回执、工具契约及输出格式等会发给 Codex。已移除常见请求元数据与额外请求头，替换常见凭据、Cookie、手机号、邮箱和本机路径，媒体用占位文本代替。诊断与裁判还会发送脱敏的反馈、检查和相关决策。脱敏是启发式的，可能漏掉敏感值或改变决策。直接包装 SDK 仍走原有客户端。真实运行会执行 Agent 工具，务必使用可控数据和权限。
- 当前代理支持文本型 Chat Completions 和函数工具。它把消息与工具契约交给 `codex exec` 生成结构化决策。SSE 在整步生成后分块返回。SDK 直接包装支持非流式 `create`，流式请使用代理。尚未接入 Responses、Anthropic 原生协议、多模态和端到端沙箱。
- 单命令默认上限为 32 次模型调用，可用 `--max-calls N` 调整。一次成功修复 N 题的最低调用估算为实时 `2N+3`，录制基线 `N+4`。额外上下文、语义判分和重试另计。15 题实时修复至少需 33 次，默认预算不足会在推理前报错。每个样本独立运行，模型速度和额度受套餐影响。`--json` 可查看调用次数、CLI 报告的 Token 和推理阶段耗时。订阅额度无法精确折算成美元。
- `healer test` 退出码 0 表示全部通过，1 表示断言失败，2 表示配置、数据或模型调用错误。`proxy` 透传子进程退出码。

## 开发检查

```sh
pnpm check
pnpm test
pnpm run test:python    # Python 3.10+，需要 PyYAML
pnpm demo
```
