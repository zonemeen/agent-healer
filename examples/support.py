"""A small LangChain agent using real tools and a deliberately under-documented catalog."""

import os
import sys

from agent_healer.langchain import HealerCallback
from langchain.agents import create_agent
from langchain.tools import tool
from langchain_openai import ChatOpenAI


@tool
def lookup_policy(code: str) -> str:
    """按业务代码查询一条商城政策。"""
    policies = {
        "RETURN_7D": "七天内，商品未拆封且保留小票，支持无理由退货。",
        "DELIVERY": "现货通常在付款后 48 小时内发货。",
    }
    print("lookup_policy", code, flush=True)
    return policies.get(code, "未识别该业务代码，请联系运营确认。")


callback = HealerCallback("support")
model = callback.instrument(
    ChatOpenAI(
        model=os.environ["HEALER_MODEL"],
        base_url=os.environ["OPENAI_BASE_URL"],
        api_key=os.environ["OPENAI_API_KEY"],
        timeout=135,
        max_retries=0,
        use_responses_api=False,
    )
)
agent = create_agent(
    model,
    [lookup_policy],
    system_prompt="你是商城售后助手。先调用政策查询工具，再依据工具的返回值回答。查询失败时不要猜测，也不要重试。",
)
result = agent.invoke(
    {"messages": [{"role": "user", "content": sys.argv[1]}]},
    config={"callbacks": [callback], "recursion_limit": 6},
)
print(result["messages"][-1].content)
