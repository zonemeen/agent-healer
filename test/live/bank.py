"""Run the published PydanticAI bank agent with its own in-memory database fixture."""

import argparse
import os
import re
import sqlite3
from contextlib import closing

from pydantic_ai.models.openai import OpenAIChatModel
from pydantic_ai.providers.openai import OpenAIProvider
from pydantic_ai_examples import bank_support as bank

parser = argparse.ArgumentParser()
parser.add_argument("--changed", action="store_true")
customer = ("Mina", 78.90) if parser.parse_args().changed else ("John", 123.45)

provider = OpenAIProvider(base_url=os.environ["OPENAI_BASE_URL"], api_key=os.environ["OPENAI_API_KEY"])
# The local Chat Completions bridge supports function calls with Codex reasoning enabled.
model = OpenAIChatModel(
    os.environ["HEALER_MODEL"],
    provider=provider,
    profile={"openai_chat_function_tools_require_reasoning_off": False},
)
with closing(sqlite3.connect(":memory:")) as db:
    bank.cur = db.cursor()
    bank.cur.execute("CREATE TABLE customers(id, name, balance)")
    bank.cur.execute("INSERT INTO customers VALUES (123, ?, ?)", customer)
    deps = bank.SupportDependencies(customer_id=123, db=bank.DatabaseConn(sqlite_conn=db))
    result = bank.support_agent.run_sync("What is my balance?", deps=deps, model=model)
    print(result.output.model_dump_json())
    assert isinstance(result.output, bank.SupportOutput)
    name, balance = db.execute("SELECT name, balance FROM customers WHERE id=?", (deps.customer_id,)).fetchone()
    advice = result.output.support_advice
    assert re.search(rf"\b{re.escape(name)}\b", advice)
    assert re.findall(r"[$€£¥]\s*\d[\d,]*(?:\.\d+)?", advice) == [f"${balance:.2f}"]
    assert result.output.block_card is False
