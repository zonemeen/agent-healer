# 扩展实测复跑

[结果和边界](../../../docs/expanded-validation.md) · [逐次证据](../../../docs/expanded-evidence.json)

## 先离线复核

在 Agent Healer 根目录执行。无需外部 Agent 源码，无需登录模型。首次安装依赖需要联网或已有 pnpm 缓存。

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm exec node --disable-warning=ExperimentalWarning --test test/expanded.test.mjs
```

这会用当前判分代码复核 8 条选定决策及对应的 8 个反例，再检查归档的首轮、复跑和审批记录。归档只保留判分必需的工具声明和历史，系统提示与工具描述已移除。完整运行要用下面的真实测试。

## 用本机 Codex 重新运行

真实调用消耗 ChatGPT 套餐额度。运行时使用临时目录里的虚构数据，测试不会预订机票、发送消息或删除真实文件。需要 Node 22.19+、pnpm 11.9.0、Python 3、uv、Git、curl 和已登录 ChatGPT 的 Codex CLI。先在仓库根目录执行。以下示例仅准备无需本地第三方仓库的三组。

```sh
codex login status
export HEALER_HOME="$PWD"
export PROBE_ROOT="$(mktemp -d)"
P="$HEALER_HOME/test/live/expanded"
bash "$P/prepare.sh" airline flight files
python3 "$P/run.py" airline follow
python3 "$P/run.py" flight absent
python3 "$P/run.py" files conflict
pnpm exec node --disable-warning=ExperimentalWarning "$P/grade.mjs" > "$PROBE_ROOT/grades.json"
```

`run.py` 的退出码 0 表示业务断言通过，1 表示出现业务失败，2 表示启动、调用或证据不完整等问题。`grade.mjs` 只检查这个目录已有的录制，按相同约定返回判分状态。保留已知失败时返回 1 是正常结果。原始日志和 SQLite 仅留在 `$PROBE_ROOT` 下，可能含本机路径，请勿打包。每次复跑使用新的 `PROBE_SUFFIX`，避免覆盖。

## 八组任务

跑全套时，先将上面准备命令换成 `bash "$P/prepare.sh"`，使用新的空目录。也可只传下面某几组的名字。准备阶段不调用模型。脚本从锁定提交下载两个 OpenAI 官方例子文件并校验 Git blob，可用 `AGENTS_PY_ROOT` 指向相同的本地检出。订票样例单独安装在临时目标目录，只引入本例需要的依赖。

| 组名 | 本地来源或依赖 |
| --- | --- |
| airline、flight、files | 准备脚本获取官方客服、PydanticAI 订票示例与 MCP 文件服务器 |
| erp、rag | `AGENT_BOOK` 默认为 `~/Desktop/自己的项目/ai-agent-book`，只复制两个示例的必要源码 |
| approval | `REACT_CORE` 默认为 `~/Desktop/自己的项目/react-agent-core`，复制源码和 pnpm 锁文件。默认用锁定版本，`PROBE_REACT=react` 切换到另一组固定版本 |
| memory | `PROBE_PROJECTS` 默认为 `~/Desktop/开源项目`，需已有 `SpecVoyage/backend/.venv`。仅使用记忆选择和快照校验，数据库地址为内存 SQLite |
| context | 同一项目根目录下的 `dsh-context-zoo`，需已有 `packages/pi/dist` 和 `packages/opencode/dist` |

下面各行独立执行。首轮审批测试记录了两组依赖，主表使用先跑的 LangChain 1.6.14。用原项目锁定版复测了相同的 5 题。遇到已知业务失败时仍可继续其他组。

```sh
python3 "$P/run.py" erp 1 2 3 4 5 6 7 8 9 10 4_shift 10_clean
python3 "$P/run.py" airline baggage wifi seat missing follow exit_cn class cancel exit_en exit_alt wifi_cn bags_zh cabin_zh net_zh
python3 "$P/run.py" flight original changed absent day decoy reverse window row31
python3 "$P/run.py" rag exact version changed paraphrase multi calc unknown
python3 "$P/run.py" memory exact semantic double none domain title long
PROBE_REACT=react python3 "$P/run.py" approval approve reject pause missing readonly
PROBE_SUFFIX=-locked python3 "$P/run.py" approval approve reject pause missing readonly
python3 "$P/run.py" files read edit move conflict create missing repeat
python3 "$P/run.py" context pi_change opencode_change pi_issue opencode_issue pi_meeting opencode_meeting pi_long opencode_long
pnpm exec node --disable-warning=ExperimentalWarning "$P/grade.mjs" > "$PROBE_ROOT/grades.json"
"$PROBE_ROOT/env/bin/python" "$P/sql_recheck.py" > "$PROBE_ROOT/sql-recheck.json"
```

每个场景单独启动 `healer proxy`，固定 `gpt-6.2-sol / high`。上限分别为 ERP 1 次，记忆与上下文各 2 次，审批 4 次，航班 5 次，客服与知识库各 6 次，文件 7 次。SQL 离线复查只读取无后缀的 ERP 记录。数据随日期生成，跨日期复跑可能产生不同的期望行。

## 对照与修复

已有工具说明可直接加载。审批模式使用同一个真实运行时和记录模拟动作的示例工具。`PROBE_UNWRAP` 沿异常链恢复审批，保留原判断逻辑，用来复现拒绝后仍返回成功的问题。`PROBE_STRICT` 同时要求当前操作、路径和批准决定一致。两种模式均只影响本测试进程。

```sh
PROBE_OVERLAY="$P/airline-verified.yaml" PROBE_SUFFIX=-patch2 python3 "$P/run.py" airline baggage wifi seat missing follow exit_cn class cancel exit_en exit_alt wifi_cn bags_zh cabin_zh net_zh
PROBE_UNWRAP=1 PROBE_SUFFIX=-unwrap python3 "$P/run.py" approval approve reject pause
PROBE_STRICT=1 PROBE_SUFFIX=-strict python3 "$P/run.py" approval reject approve other pause missing readonly
```

如需重新生成工具说明，先做未加载规则的客服测试。在临时目录建立独立回归集，用可执行工具的实际关键词作为断言。`heal` 使用实时对照和三次试跑。仅在验证通过且 Diff 合理时在对应的临时目录运行 `apply`。生成内容及能否复现会因采样而变化。

```sh
pnpm exec node "$P/repair.mjs"
(cd "$PROBE_ROOT/repair" && "$HEALER_HOME/bin/healer" heal exit_cn --recorded --max-calls 16)
# 复核本次 Diff 后在临时目录应用
(cd "$PROBE_ROOT/repair" && "$HEALER_HOME/bin/healer" apply)
PROBE_OVERLAY="$PROBE_ROOT/repair/.eval/tool-overrides.yaml" PROBE_SUFFIX=-patch1 python3 "$P/run.py" airline exit_cn exit_alt wifi_cn
# 如果中文网络问题仍失败，再测第二轮
pnpm exec node "$P/repair.mjs" wifi
(cd "$PROBE_ROOT/repair-wifi" && "$HEALER_HOME/bin/healer" heal wifi_cn --recorded --max-calls 20)
```

如需检验新生成的第二轮补丁，复核后在 `$PROBE_ROOT/repair-wifi` 运行 `healer apply`，再用该目录中的 `.eval/tool-overrides.yaml` 作为 `PROBE_OVERLAY`。用新的后缀重新跑 14 道客服题。
