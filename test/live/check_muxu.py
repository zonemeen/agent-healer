"""Run Muxu's original intent and assembly nodes with an in-memory deck."""

import asyncio
import json
import os
import sys
from pathlib import Path

from muxu.agent.graph import Runtime, build_graph
from muxu.agent.model import ModelClient
from muxu.agent.schema import ComposedPage, RequestSpec
from muxu.slides.revision import slide_hashes
from muxu.slides.schema import Deck

prompts = {
    "order": "将复盘这一页移到预算之前，首页保持不变。",
    "paraphrase": "请对调第 2 页和最后一页，其他内容原封不动。",
    "unclear": "帮我删掉那一页。",
}


async def emit(event, payload):
    pass


async def run(task):
    pages = [("intro", "项目概览"), ("budget", "预算"), ("review", "复盘")]
    previous = Deck(
        title="项目复盘测试",
        slides=[
            ComposedPage(id=key, title=title, frame={}, html=f'<p id="item">{title}样例</p>', notes="保留原备注")
            for key, title in pages
        ],
    )
    before = slide_hashes(previous)
    url = os.environ["OPENAI_BASE_URL"]
    assert url.startswith("http://127.0.0.1:")
    client = ModelClient(
        {
            "provider": "openai",
            "model_id": os.environ["HEALER_MODEL"],
            "base_url": url,
            "output_mode": "json_schema",
            "reasoning_effort": "high",
        },
        os.environ["OPENAI_API_KEY"],
    )
    graph = build_graph(Runtime(Path.cwd(), Path.cwd(), client, None, "", emit), None)
    state = {"request": RequestSpec(request=prompts[task]), "previous": previous, "collection": [], "sources": []}
    state.update(await graph.nodes["intent"].ainvoke(state))
    intent = state["intent"]
    log = {"prompt": prompts[task], "before": list(before), "intent": intent.model_dump(), "assembled": False}
    if task != "unclear" and not intent.question and intent.operation == "reorder":
        updated = (await graph.nodes["assemble"].ainvoke(state))["deck"]
        log.update(assembled=True, after=[p.id for p in updated.slides], same_content=before == slide_hashes(updated))
    print(json.dumps(log, ensure_ascii=False))
    if task == "unclear":
        assert intent.question and not intent.targetIds
    else:
        assert log["assembled"] and log["after"] == ["intro", "review", "budget"] and log["same_content"]


asyncio.run(run(sys.argv[1]))
