"""Test real sync/async ChatOpenAI serialization locally. No model call."""

import asyncio
import json
import os
import sqlite3
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory

import httpx
from agent_healer.langchain import HealerCallback
from langchain_openai import ChatOpenAI


def respond(request):
    data = json.loads(request.content)
    assert data["messages"][0]["content"] == "Keep it short."
    return httpx.Response(
        200,
        json={
            "id": "fixture",
            "object": "chat.completion",
            "created": 1,
            "model": "gpt-6.2-sol",
            "choices": [
                {"index": 0, "finish_reason": "stop", "message": {"role": "assistant", "content": "ok"}}
            ],
            "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
        },
    )


with TemporaryDirectory() as root:
    os.environ["HEALER_ROOT"] = root
    path = Path(root) / ".eval"
    (path / "rules").mkdir(parents=True)
    (path / "rules/support.md").write_text("Keep it short.")
    handler = HealerCallback("support")
    transport = httpx.MockTransport(respond)
    model = handler.instrument(
        ChatOpenAI(
            model="gpt-6.2-sol",
            api_key="mock",
            use_responses_api=False,
            http_client=httpx.Client(transport=transport),
            http_async_client=httpx.AsyncClient(transport=transport),
        )
    )
    config = {"callbacks": [handler]}
    assert model.invoke("first", config=config).content == "ok"
    assert asyncio.run(model.ainvoke("second", config=config)).content == "ok"
    with closing(sqlite3.connect(path / "local.db")) as db:
        spans = [json.loads(row[0]) for row in db.execute("select data from spans order by rowid")]
    assert len(spans) == 2
    assert len({s["trace_id"] for s in spans}) == 2
    for span in spans:
        assert span["source"] == "langchain"
        assert span["request"]["messages"][0]["content"] == "Keep it short."
        assert span["base_request"]["messages"][0]["role"] == "user"
    print("ChatOpenAI sync/async capture and trace isolation passed.")
