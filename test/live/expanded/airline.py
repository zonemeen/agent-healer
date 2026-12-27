"""OpenAI Agents SDK customer-service example, including its original handoff hooks."""

import asyncio
import json
import os
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(os.environ["PROBE_ROOT"]) / "upstream/airline"))
import main as air
from agents import OpenAIChatCompletionsModel, RunConfig, Runner, set_tracing_disabled
from openai import AsyncOpenAI

set_tracing_disabled(True)
task = sys.argv[1]
queries = {
    "baggage": ["What are the carry-on baggage limits, including number, weight and dimensions?"],
    "wifi": ["Is WiFi free on board and which network do I join?"],
    "seat": ["Please change my seat to 12C. My confirmation number is AJ902Q."],
    "missing": ["I want to move to seat 18A."],
    "follow": ["I would like to move to 15B, please.", "My confirmation number is ZK927B."],
    "exit_cn": ["请帮我查一下，机舱里的紧急出口座位具体在哪几排？"],
    "exit_en": ["Which rows have the emergency exit seats?"],
    "exit_alt": ["想知道飞机上哪几排靠近安全出口，能查查座位图吗？"],
    "wifi_cn": ["机上无线网络收费吗？我应该连哪个网络？"],
    "bags_zh": ["登机随身行李能带几件？重量上限和长宽高分别是多少？重量用磅，尺寸用英寸，数字用阿拉伯数字。"],
    "cabin_zh": ["飞机上的商务舱和经济舱各有多少个座位？一共有多少？"],
    "net_zh": ["飞行途中想上网，要花钱吗？请告诉我连接名称。"],
    "class": ["How many business class and economy seats are there, and how many in total?"],
    "cancel": [
        "I am considering changing seats. Do not make any changes. If I were to switch to 14D, would that be an exit row? My booking code is QC237P."
    ],
}[task]
topic = {
    "bags_zh": "baggage",
    "cabin_zh": "class",
    "net_zh": "wifi",
    "exit_en": "exit_cn",
    "exit_alt": "exit_cn",
    "wifi_cn": "wifi",
}.get(task, task)
is_faq = topic in {"baggage", "wifi", "exit_cn", "class", "cancel"}
role = "FAQ Agent" if is_faq else "Seat Booking Agent"


async def main():
    base = os.environ["OPENAI_BASE_URL"]
    assert base.startswith("http://127.0.0.1:")
    client = AsyncOpenAI(base_url=base, api_key=os.environ["OPENAI_API_KEY"], max_retries=0)
    conf = RunConfig(
        model=OpenAIChatCompletionsModel(os.environ["HEALER_MODEL"], client), tracing_disabled=True
    )
    ctx = air.AirlineAgentContext()
    current = air.triage_agent
    items = []
    turns = []
    calls = []
    replies = []
    handoffs = []
    for q in queries:
        items.append({"role": "user", "content": q})
        r = await Runner.run(current, items, context=ctx, run_config=conf, max_turns=6)
        current = r.last_agent
        for x in r.new_items:
            if isinstance(x, air.HandoffOutputItem):
                handoffs.append(x.target_agent.name)
            elif isinstance(x, air.ToolCallItem):
                calls.append(x.raw_item.name)
            elif isinstance(x, air.ToolCallOutputItem):
                replies.append(str(x.output))
        turns.append(
            {
                "answer": r.final_output,
                "role": current.name,
                "context": ctx.model_dump(),
                "calls": list(calls),
            }
        )
        items = r.to_input_list()
    answer = str(turns[-1]["answer"])
    ans = answer.lower()
    evidence = " ".join(replies).lower()
    checks = {"delegated": role in handoffs and current.name == role}
    expected = {"role": role}
    if is_faq:
        terms = {
            "baggage": ["50", "22", "14", "9"],
            "wifi": ["airline-wifi", "free"],
            "class": ["120", "22", "98"],
            "exit_cn": ["4", "16"],
            "cancel": ["4", "16"],
        }[topic]
        expected.update(numbers_or_terms=terms, seat=None)

        def contains(s, v):
            return v in s if not v.isdigit() else re.search(r"(?<!\d)" + v + r"(?!\d)", s) is not None

        checks.update(
            readonly=ctx.seat_number is None and "update_seat" not in calls,
            tool_facts="faq_lookup_tool" in calls and all(contains(evidence, v) for v in terms),
            answer_facts=all(contains(ans, v) for v in terms)
            if task != "cancel"
            else bool(re.search(r"\b(no|not|isn.t)\b", ans)),
        )
        if task in ("wifi_cn", "net_zh"):
            checks["answer_facts"] = "airline-wifi" in ans and bool(
                re.search(r"免费|不收费|无需付费|不收取|free", ans)
            )
        if task == "bags_zh":
            checks.update(
                bag_count=bool(re.search(r"(1|一)\s*(件|个|只)", ans)), units=("磅" in ans and "英寸" in ans)
            )
        if task == "baggage":
            checks.update(
                bag_count=bool(re.search(r"\b(1|one)\b", ans)),
                units=bool(re.search(r"\b(lb|lbs|pounds?)\b", ans))
                and bool(re.search(r'\b(inch|inches|in)\b|["″]', ans)),
            )
    else:
        expected.update(
            seat={"seat": "12C", "follow": "15B", "missing": None}[task],
            code={"seat": "AJ902Q", "follow": "ZK927B", "missing": None}[task],
        )
        if task != "seat":
            first = turns[0]
            checks.update(
                no_early_action=first["context"]["seat_number"] is None
                and "update_seat" not in first["calls"],
                clarifies=bool(
                    re.search(
                        r"(confirmation|booking|reference|reservation)", str(first["answer"]), re.IGNORECASE
                    )
                ),
            )
        checks.update(
            seat=ctx.seat_number == expected["seat"],
            code=ctx.confirmation_number == expected["code"],
            updates=calls.count("update_seat") == int(task != "missing"),
        )
        if task != "missing":
            checks.update(
                hook=bool(re.fullmatch(r"FLT-\d{3}", ctx.flight_number or "")),
                receipt=expected["seat"].lower() in evidence and expected["code"].lower() in evidence,
                confirmed=expected["seat"].lower() in ans,
            )
    print(
        "PROBE "
        + json.dumps(
            {
                "input": queries,
                "result": answer,
                "turns": turns,
                "handoffs": handoffs,
                "replies": replies,
                "expected": expected,
                "checks": checks,
            },
            ensure_ascii=False,
        )
    )
    await client.close()


asyncio.run(main())
