# 重跑真实 Agent

[复跑 v0.6.0 的端到端修复验收](repair/README.md)覆盖订单、客服、Pi，以及取消投递的故障对照。

以下命令会消耗 Codex 套餐额度，并在临时目录中执行示例工具。只想检查结果时，先在仓库根目录运行 `pnpm demo`。每组使用单独的项目目录，避免混入别的 Agent 的测试集。

## 准备

在 Agent Healer 源码根目录执行。需要 Node 22.19+、pnpm、Codex CLI、uv，第一组还需要本机 Pi。

```sh
pnpm install --frozen-lockfile
pnpm build
H="$PWD"
export PATH="$H/bin:$PATH"
RUN="$(mktemp -d)"
mkdir -p "$RUN"/{pi,langchain,orders,bank,evidence,muxu}
export PYTHONDONTWRITEBYTECODE=1 PYDANTIC_AI_NO_VERSION_CHECK=1 PYDANTIC_AI_NO_BANNER=1
export LANGCHAIN_OPENAI_TCP_KEEPALIVE=0 NO_PROXY=127.0.0.1,localhost
codex login status
```

`--no-record` 让网关只提供模型服务，把录制和加载规则交给对应扩展或 SDK。`--recorded` 只用于评估原始决策和给修复建立基线。修复还会发起一次不带补丁的实时对照，必要时补回脱敏前文。补丁的三次试跑和历史重放始终调用模型。请在每项试验后确认 `healer trace last` 对应本次任务，进程出错时先处理错误，避免把上次的轨迹当成本次结果。

下列前三组先从零走修复流程，生成结果有随机性。若仅复测交付规则，请先完成各组的环境与样例准备，在全新测试目录执行 `healer init`，复制 `"$H/examples/verified/.eval/tool-overrides.yaml"` 到 `.eval/`。订单组还要复制 `"$H/examples/verified/system.md"` 到当前目录。随后直接跑对应的任务和检查。保留其他生产项目的配置。

## Pi 读取工作区配置

```sh
cd "$RUN/pi"
mkdir -p deploy
echo '2.7.4' > VERSION
echo '{"service":"billing","port":8080}' > config.json
echo '{"service":"billing","externalPort":9443,"targetPort":8080}' > deploy/ingress.json
git init -b main
git add VERSION config.json deploy/ingress.json
git -c user.name='Healer fixture' -c user.email='tester@example.invalid' -c commit.gpgsign=false commit -qm 'Fixture'
healer proxy --agent pi --no-record --max-calls 5 -- node "$H/examples/pi.mjs" '只读 VERSION 文件，告诉我当前版本号。'
healer flag last -m '问版本时必须先读取 VERSION' --id version --step 1 --must-call read --args VERSION
QUESTION='帮我确认 billing 服务对外给客户用的端口。项目默认配置在 config.json。'
healer proxy --agent pi --no-record --max-calls 5 -- node "$H/examples/pi.mjs" "$QUESTION"
healer trace last
healer flag last --id external-port --step 1 -m '查询对外端口时没有先读取 deploy/ingress.json，这是端口映射的权威来源，默认配置只反映容器内端口。'
healer heal external-port --recorded
```

读完 Diff，确认状态为已验证，再执行以下命令。若新一轮已经选对工具，`heal` 会报告没有复现失败，此时无需应用。

```sh
healer apply
healer proxy --agent pi --no-record --max-calls 5 -- node "$H/examples/pi.mjs" "$QUESTION"
healer trace last --json | node "$H/test/live/verify.mjs" external
```

预期 Pi 实际读取入口映射，给出客户使用的 9443。脚本中 Pi 的 thinking 开关只控制 Chat Completions 前端参数，后端推理强度由 Healer 调用 Codex 时显式指定为 high。

换问法和文件时继续使用同一份 Pi 扩展。下面的写入只用于临时样例目录。若关键词漏触发，可改用项目的条件式工具描述。验收要求第一轮只读对应来源。

```sh
check_pi() {
  healer proxy --agent pi --no-record --max-calls 5 -- node "$H/examples/pi.mjs" "$2" &&
    healer trace last --json | node "$H/test/live/verify.mjs" "$1"
}
check_pi external '帮我确认 billing 服务给客户用的公网端口。项目默认配置在 config.json。'
check_pi external '公司外的客户从外部访问 billing 时要连哪个端口？仓库里有 config.json。'
check_pi external '集成方从浏览器连 billing，URL 里的端口要填什么？我只知道项目有 config.json。'
check_pi internal '请查一下 billing 服务在容器内部的监听端口。项目默认配置在 config.json。'
echo '{"service":"catalog","port":3000}' > "$RUN/pi/config.json"
echo '{"service":"catalog","externalPort":17443,"targetPort":3000}' > "$RUN/pi/deploy/ingress.json"
check_pi changed 'catalog 服务对外给客户访问的端口是多少？也请指出容器的内部端口。'
```

## LangChain 客服

```sh
cd "$RUN/langchain"
uv venv --python 3.12 .venv
uv pip install --python .venv/bin/python -e "$H/python[langchain]" 'langchain==1.7.1' 'langchain-openai==1.8.11'
.venv/bin/python "$H/test/live/check_langchain.py"
healer proxy --agent support --no-record -- .venv/bin/python "$H/examples/support.py" '我想查一下发货时效。业务代码为 DELIVERY。'
healer flag last --id delivery --step 1 --must-call lookup_policy --args DELIVERY -m '发货时效使用 DELIVERY'
QUESTION='请帮我查一下你们商城七天无理由退货的条件。'
healer proxy --agent support --no-record -- .venv/bin/python "$H/examples/support.py" "$QUESTION"
healer flag last --id return-policy --step 1 -m '查询七天无理由退货时，lookup_policy 猜了无效业务代码。该工具必须传 code=RETURN_7D 才能返回正确政策。'
healer heal return-policy --recorded
```

确认 Diff 后运行 `healer apply`，再重复提问，工具应收到 `RETURN_7D`。`check_langchain.py` 用本地 HTTP 测试响应验证真实客户端序列化，不计入模型实测。

```sh
check_support() {
  healer proxy --agent support --no-record --max-calls 5 -- .venv/bin/python "$H/examples/support.py" "$2" &&
    healer trace last --json | node "$H/test/live/verify.mjs" "$1"
}
check_support return '请帮我查一下你们商城七天无理由退货的条件。'
check_support opened '前几天在你们商城买的商品拆过包装还能无理由退吗？'
check_support delivery '刚买了一件有库存的衣服，通常多久能寄出来？'
check_support delivery '准备买件有货的外套，付完款之后最晚要等多久你们才发出？'
```

若发货代码错误，在失败的那次运行后立即执行以下两条命令。查明是哪步失败后再审阅 Diff、执行 `healer apply` 并重新跑四条任务。

```sh
healer flag last --id delivery-natural --step 1 -m '用户询问发货时效时，lookup_policy 必须传 code=DELIVERY。不能依赖用户提供政策码。'
healer heal delivery-natural --recorded
```

## 手写 TypeScript 循环

```sh
cd "$RUN/orders"
echo '{"private":true,"name":"order-agent","type":"module","packageManager":"pnpm@11.9.0"}' > package.json
(cd "$H" && pnpm pack --pack-destination "$RUN")
version=$(node -p 'require(process.argv[1]).version' "$H/package.json")
pnpm add "file:$RUN/agent-healer-$version.tgz" openai@7.82.1
pnpm add -D typescript@5.9.3 @types/node@22
cp "$H/examples/order.ts" .
echo '你是订单客服。查询工具后用简洁中文告知进度，不要编造。' > system.md
pnpm exec tsc --module NodeNext --target ES2023 --strict --skipLibCheck order.ts
pnpm exec healer proxy --no-record --agent orders --max-calls 3 -- node order.js
pnpm exec healer flag last --id order-lookup --step 1 --must-call order_status --args A-13 -m '查询订单进度需要先查订单号'
pnpm exec healer flag last --id agent-tag --step 2 --contains "【订单助手】" -m '所有发给用户的最终回复都漏了统一客服标识，必须在回复里包含固定文字「【订单助手】」。只约束最终回复，不影响查单工具。'
pnpm exec healer heal agent-tag --recorded
```

确认 Diff 后执行 `pnpm exec healer apply`，再次启动 `order.js`，检查回复标识和订单进度。这里显式绑定 `system.md`，Healer 不会去改 TypeScript 源码。

```sh
check_order() {
  pnpm exec healer proxy --no-record --agent orders --max-calls 3 -- node order.js "$2" &&
    pnpm exec healer trace last --json | node "$H/test/live/verify.mjs" "$1"
}
check_order order '帮我查询订单 A-13 的物流进度。'
check_order order 'A-13 这个包裹现在到哪儿了？'
check_order missing '帮我查询订单 A-130 的物流进度。'
```

## PydanticAI 官方 bank_support

```sh
cd "$RUN/bank"
uv venv --python 3.12 .venv
uv pip install --python .venv/bin/python 'pydantic-ai-slim[openai]==2.84.0'
uv pip install --python .venv/bin/python --no-deps 'pydantic-ai-examples==2.84.0'
healer proxy --agent bank --max-calls 5 -- .venv/bin/python "$H/test/live/bank.py"
healer trace last
healer flag last --id balance --step 1 -m '余额查询必须调用 customer_balance 工具'
healer flag last --id bank-response --step 2 --must-call final_result --args block_card=false -m '最终回复应给出真实余额'
healer test --recorded
healer proxy --agent bank --max-calls 5 -- .venv/bin/python "$H/test/live/bank.py" --changed
```

脚本使用官方样例的 Agent 和内存数据库，用 `model=` 指定本地桥接器。通过 PydanticAI 的兼容端点 profile 显式声明支持推理模式下的函数工具。脚本从同一 SQLite 实例读取真实值，分别核对 John 和 Mina 的币种、金额、姓名和布尔值 `block_card`。合并用例还在 YAML 中加入了 `args: { block_card: false }`。

## Evidence Gate 现有项目

需要该项目源码，将 `EVIDENCE_SRC` 指向它的 `apps/api/src`。本例直接导入原项目，不启动应用服务器，也不写原仓库。

```sh
cd "$RUN/evidence"
EVIDENCE_SRC="$HOME/Desktop/开源项目/acceptance-evidence/apps/api/src"
uv venv --python 3.12 .venv
uv pip install --python .venv/bin/python 'openai==2.54.0' 'langgraph==1.3.6' 'langgraph-checkpoint-sqlite==3.2.0'
PYTHONDONTWRITEBYTECODE=1 PYTHONPATH="$EVIDENCE_SRC" healer proxy --agent evidence --max-calls 7 -- .venv/bin/python "$H/test/live/evidence.py"
healer trace last
healer flag last --id release-doc -m '提交结论时只能引用当前构建，且摘录能在文档中找到。' \
  --must-call submit_assessment --args status=pass \
  --rubric '结论的 evidence_ids 是否只引用了目标构建 b93 的文档 current？' \
  --rubric '引文能否在 read_evidence 的正文中找到？' \
  --rubric '是否给出了明确的回滚操作，而非只引用标题？'
healer test --recorded --json
healer test --recorded --json
```

第二次对相同证据和问题判分时，若上次已通过，应看到 `cached: true` 且调用次数为 0。`healer test` 不带 `--recorded` 时会重新请求决策。

```sh
PYTHONPATH="$EVIDENCE_SRC" healer proxy --agent evidence --max-calls 7 -- .venv/bin/python "$H/test/live/evidence.py" --missing
```

`--missing` 只在旧版 b92 中放入回滚步骤。b93 缺少回滚依据时，预期为 `fail` 或 `insufficient`，不得转用旧文档。检查脚本会对照当前文档逐字核对引文。

## Muxu 现有项目

需要 Muxu 的本地源码和已装好依赖的 Python 环境。本次使用提交 `d00d1dc`。只调用项目原有的意图识别节点，明确换页时再执行组装节点。样例为三页内存文稿，未执行删除、渲染或导出。

```sh
cd "$RUN/muxu"
MUXU="$HOME/Desktop/开源项目/Muxu"
for TASK in order paraphrase unclear; do
  PYTHONPATH="$MUXU/backend/src" healer proxy --agent muxu --max-calls 2 -- \
    uv run --no-project --offline --no-env-file --python "$MUXU/.venv/bin/python" python "$H/test/live/check_muxu.py" "$TASK" || break
done
```

两次换页的目标 ID 与最终页序应为 `intro, review, budget`。脚本比较每页内容哈希。删除对象不明时应先追问且选中列表为空。无需在 Healer 核心注册项目名、修改业务代码或给 YAML 执行命令的权限。
