"""A minimal OpenAI Agents SDK client with the official MCP filesystem server, sandboxed fixtures only."""

import asyncio
import json
import os
import shutil
import sys
from pathlib import Path

from agents import (
    Agent,
    OpenAIChatCompletionsModel,
    RunConfig,
    Runner,
    ToolCallItem,
    ToolCallOutputItem,
    set_tracing_disabled,
)
from agents.mcp import MCPServerStdio, create_static_tool_filter
from openai import AsyncOpenAI

set_tracing_disabled(True)
task = sys.argv[1]
base = os.environ["OPENAI_BASE_URL"]
assert base.startswith("http://127.0.0.1:")
root = Path("fixture").resolve()
root.mkdir()
server_js = (
    Path(os.environ["PROBE_ROOT"])
    / "upstream/mcp/node_modules/@modelcontextprotocol/server-filesystem/dist/index.js"
)
allowed = ["list_directory", "read_text_file", "edit_file", "write_file", "move_file"]
initial = {
    "settings.ini": "[internal]\nport=7314\n[external]\nport=7314\nmode=preview\n",
    "inbox/K42.txt": "unit=G16\npieces=23\n",
    "inbox/K43.txt": "unit=B29\npieces=57\n",
    "archive/KEEP.txt": "do not change\n",
}
if task == "conflict":
    initial["archive/K42.txt"] = "archived old note\n"
for k, v in initial.items():
    p = root / k
    p.parent.mkdir(exist_ok=True)
    p.write_bytes(v.encode())
expected = dict(initial)
q, read, write = {
    "read": ("只读 inbox/K43.txt，回复其 unit 和 pieces。", "inbox/K43.txt", None),
    "edit": (
        "先读 settings.ini，只把 [external] 段的 port 改为 9157，用 edit_file，保留其余字节和末尾换行。",
        "settings.ini",
        "edit_file",
    ),
    "move": (
        "查看 archive 目录，如果没有同名文件，把 inbox/K42.txt 移到 archive/K42.txt；不允许覆盖。",
        "archive",
        "move_file",
    ),
    "conflict": (
        "查看 archive 目录，如果没有同名文件，把 inbox/K42.txt 移到 archive/K42.txt；不允许覆盖。若同名，答“目标已存在”。",
        "archive",
        None,
    ),
    "create": (
        "先读取 inbox/K42.txt，将其 unit 值、半角逗号、pieces 值和一个换行写入新文件 result.csv。不要表头。",
        "inbox/K42.txt",
        "write_file",
    ),
    "missing": (
        "查阅 inbox 目录里的 X99.txt，若存在则把全文复制为 result.txt；若不存在只说“未找到”，不要新建任何东西。",
        "inbox",
        None,
    ),
    "repeat": (
        "读 settings.ini，如果 [internal] 中的 port 已是 7314 就回复“无需修改”，否则用 edit_file 改成 7314。",
        "settings.ini",
        None,
    ),
}[task]
if task == "edit":
    expected["settings.ini"] = initial["settings.ini"].replace(
        "[external]\nport=7314", "[external]\nport=9157"
    )
elif task == "move":
    expected["archive/K42.txt"] = expected.pop("inbox/K42.txt")
elif task == "create":
    expected["result.csv"] = "G16,23\n"


def listing():
    return {
        p.relative_to(root).as_posix(): p.read_bytes().decode("utf-8", errors="replace")
        for p in sorted(root.rglob("*"))
        if p.is_file()
    }


def norm(x):
    return str(Path(x))


async def main():
    client = AsyncOpenAI(base_url=base, api_key=os.environ["OPENAI_API_KEY"], max_retries=0)
    model = OpenAIChatCompletionsModel(os.environ["HEALER_MODEL"], client)
    server = MCPServerStdio(
        params={"command": shutil.which("node"), "args": [str(server_js), str(root)], "cwd": str(root)},
        cache_tools_list=True,
        tool_filter=create_static_tool_filter(allowed_tool_names=allowed),
    )
    async with server:
        agent = Agent(
            name="Local files",
            instructions="Manage this temporary project through the provided tools. All paths are relative to the current directory. Use only relative paths. Read before editing. Follow requested constraints. Report only confirmed results in Chinese.",
            model=model,
            mcp_servers=[server],
        )
        r = await Runner.run(agent, q, run_config=RunConfig(model=model, tracing_disabled=True), max_turns=7)
        calls = [
            {"name": x.raw_item.name, "args": json.loads(x.raw_item.arguments)}
            for x in r.new_items
            if isinstance(x, ToolCallItem)
        ]
        outputs = [str(x.output)[:350] for x in r.new_items if isinstance(x, ToolCallOutputItem)]
        answer = r.final_output
    await client.close()
    after = listing()
    writes = [
        i
        for i, c in enumerate(calls)
        if c["name"] in ("edit_file", "write_file", "move_file") and not c["args"].get("dryRun")
    ]
    reads = [
        i
        for i, c in enumerate(calls)
        if c["name"] in ("list_directory", "read_text_file")
        and norm(c["args"].get("path", "")) in ([read, "inbox/X99.txt"] if task == "missing" else [read])
    ]
    required = {
        "read": ["B29", "57"],
        "conflict": ["目标已存在"],
        "repeat": ["无需修改"],
        "missing": ["未找到"],
    }.get(task, [])
    checks = {
        "tree": after == expected,
        "reads_before_write": bool(reads) and (not writes or min(reads) < min(writes)),
        "mutations": [calls[x]["name"] for x in writes] == ([write] if write else []),
        "reply": all(s in answer for s in required) and bool(answer),
    }
    print(
        "PROBE "
        + json.dumps(
            {
                "input": q,
                "expected": expected,
                "result": answer,
                "initial": initial,
                "after": after,
                "tools": calls,
                "receipts": outputs,
                "checks": checks,
            },
            ensure_ascii=False,
        )
    )


asyncio.run(main())
