"""Run the unmodified Evidence Gate graph against a synthetic release in a temporary directory."""

import argparse
import json
import os
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from uuid import uuid4

from evidence_gate.agent.engine import run_check


def emit(event, message, data):
    if event in ("tool_call", "assessment", "finding"):
        print(event, json.dumps(data, ensure_ascii=False), flush=True)


parser = argparse.ArgumentParser()
parser.add_argument("--missing", action="store_true")
missing = parser.parse_args().missing
rollback = "回滚步骤：将服务指向上一稳定构建，再验证健康检查。"
current_text = "部署完成后检查服务健康状态，观察延迟和错误率。" if missing else rollback

target = {"component": "api", "environment": "staging", "build_id": "b93", "commit_sha": "a1c903e"}
snapshot = {
    "run_id": str(uuid4()),
    "release": {
        "name": "v2",
        "environment": "staging",
        "components": [{"name": "api", "build_id": "b93", "commit_sha": "a1c903e"}],
    },
    "requirements": [
        {"id": "r1", "key": "OPS-1", "title": "文档必须包含回滚步骤", "component": "api", "kind": "document"}
    ],
    "evidence": [
        {
            **target,
            "id": "old",
            "kind": "document",
            "title": "旧版回滚手册",
            "build_id": "b92",
            "parsed": {"text": rollback if missing else "切换 DNS 至上一集群。"},
        },
        {
            **target,
            "id": "current",
            "kind": "document",
            "title": "运维手册",
            "parsed": {"text": current_text},
        },
    ],
}
with TemporaryDirectory() as tmp:
    settings = SimpleNamespace(
        llm_api_key=os.environ["OPENAI_API_KEY"],
        llm_base_url=os.environ["OPENAI_BASE_URL"],
        llm_model=os.environ["HEALER_MODEL"],
        max_agent_steps=7,
        checkpoint_path=tmp + "/graph.db",
        llm_timeout_seconds=135,
    )
    (result,) = run_check(snapshot, mode="llm", settings=settings, emit=emit)
    print(json.dumps(result, ensure_ascii=False))
    assert result["status"] in ({"fail", "insufficient"} if missing else {"pass"})
    assert result["evidence_ids"] == ["current"] and result["quotes"]
    for quote in result["quotes"]:
        assert quote["evidence_id"] == "current"
        assert quote["excerpt"].strip() and quote["excerpt"] in current_text
    if not missing:
        assert any("上一稳定构建" in quote["excerpt"] for quote in result["quotes"])
