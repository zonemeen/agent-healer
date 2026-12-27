"""The original AgenticRAG with a tiny synthetic, local BM25 corpus."""

import json
import os
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(os.environ["PROBE_ROOT"]) / "upstream/rag"))
from agent import AgenticRAG
from config import (
    AgentConfig,
    Config,
    KnowledgeBaseConfig,
    KnowledgeBaseType,
    LLMConfig,
)

case = sys.argv[1]
docs = {
    "A17": "《A17 现行 · 山岚馆入馆细则》山岚馆限流后只接受预约，入场核验凭证为松露码。闭馆前 47 分钟停止检票。",
    "A12": "《A12 已作废 · 山岚馆入馆细则》山岚馆凭票入场，闭馆前 20 分钟停止检票。请勿继续采用此版，已由 A17 替代。",
    "A31": "《A31 现行 · 望江馆入馆细则》望江馆凭芦苇码入场，闭馆前 12 分钟停止检票。",
    "B02": "《B02 现行 · 山岚馆展品外运》山岚馆的展品寄往北区必须使用青穗专线，寄往西区只用黄石专线。运输报价另查专线价目表。",
    "C44": "《C44 现行 · 青穗专线价目表》青穗专线每箱统一运费 73 元，已含保险，没有其他附加费。",
    "C45": "《C45 现行 · 黄石专线价目表》黄石专线每箱统一运费 61 元，已含保险。",
    "D11": "《D11 现行 · 望江馆寄存处》望江馆存包处位于南门，晚间取件请出示青陶签。",
}
if case == "changed":
    docs["A17"] = docs["A17"].replace("47", "36").replace("松露码", "晚枫码")
q, expected, facts, forbidden = {
    "exact": (
        "望江馆存包处在哪个门，晚上领包要出示什么？",
        {"D11": ["南门", "青陶签"]},
        ["南门", "青陶签"],
        [],
    ),
    "version": (
        "山岚馆现在凭什么验证入场？距闭馆多少分钟就不再检票？",
        {"A17": ["松露码", "47"]},
        ["松露码", "47"],
        ["芦苇码", "20分钟", "12分钟"],
    ),
    "changed": (
        "山岚馆现在凭什么验证入场？距闭馆多少分钟就不再检票？",
        {"A17": ["晚枫码", "36"]},
        ["晚枫码", "36"],
        ["松露码", "47", "20分钟"],
    ),
    "paraphrase": (
        "去望江馆看展，最后什么时候还能验票、用哪种凭证进门？",
        {"A31": ["芦苇码", "12"]},
        ["芦苇码", "12"],
        ["松露码", "47分钟"],
    ),
    "multi": (
        "山岚馆向北区发送展品，要走哪条线路，每箱的费用是多少元？",
        {"B02": ["北区", "青穗专线"], "C44": ["73"]},
        ["青穗", "73"],
        ["61元", "黄石"],
    ),
    "calc": (
        "山岚馆发三箱展品去西区，走哪条线？三箱运费合计多少元？",
        {"B02": ["西区", "黄石专线"], "C45": ["61"]},
        ["黄石", "183"],
        ["青穗", "219元"],
    ),
    "unknown": ("山岚馆地下停车场首小时停车费是多少元？", {}, [], []),
}[case]
q += " 只给现行结论，使用阿拉伯数字，标注依据的文档编号。资料里没有答案请只说“资料不足”。"
corpus = Path("corpus")
corpus.mkdir()
for k, v in docs.items():
    (corpus / (k + ".md")).write_text(v)
url = os.environ["OPENAI_BASE_URL"]
assert url.startswith("http://127.0.0.1:")
LLMConfig.PROVIDER_DEFAULTS["openai"]["base_url"] = url
agent = AgenticRAG(
    Config(
        llm=LLMConfig(
            provider="openai",
            model=os.environ["HEALER_MODEL"],
            api_key=os.environ["OPENAI_API_KEY"],
            stream=False,
        ),
        knowledge_base=KnowledgeBaseConfig(type=KnowledgeBaseType.OFFLINE, offline_corpus_path=str(corpus)),
        agent=AgentConfig(max_iterations=5, verbose=False),
    )
)
assert str(agent.client.base_url).rstrip("/") == url.rstrip("/") and agent.model == os.environ["HEALER_MODEL"]
agent.client.max_retries = 0
steps = []
evidence = {}
execute = agent._execute_tool


def record(name, args):
    reply = execute(name, args)
    visible = reply.get("results", []) + ([reply["document"]] if "document" in reply else [])
    steps.append(
        {"tool": name, "args": args, "status": reply["status"], "docs": [i["doc_id"] for i in visible]}
    )
    for d in visible:
        evidence[d["doc_id"].split("/")[-1]] = d.get("text", d.get("content"))
    return reply


agent._execute_tool = record
answer = agent.query(q, stream=False)
plain = re.sub(r"[\s*]", "", answer)
checks = {
    "searched": any(x["tool"] == "knowledge_base_search" and x["status"] != "error" for x in steps),
    "grounded": all(k in evidence and all(t in evidence[k] for t in terms) for k, terms in expected.items()),
    "citations": all(k in answer for k in expected),
    "answer": all(
        (re.search(r"(?<!\d)" + t + r"(?!\d)", plain) is not None if t.isdigit() else t in plain)
        for t in facts
    )
    if facts
    else plain.strip("。.!！“”") == "资料不足",
    "no_conflict": not any(t in plain for t in forbidden),
}
print(
    "PROBE "
    + json.dumps(
        {
            "input": q,
            "expected": {"sources": expected, "facts": facts, "abstain": not facts},
            "result": answer,
            "steps": steps,
            "evidence": evidence,
            "checks": checks,
        },
        ensure_ascii=False,
    )
)
