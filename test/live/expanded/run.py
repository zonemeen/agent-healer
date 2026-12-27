"""Run a bounded set of isolated Healer probes. Do not reuse a task directory."""

import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

P = Path(__file__).resolve().parent
ROOT = Path(os.environ["PROBE_ROOT"]).resolve()
H = Path(os.environ.get("HEALER_HOME", P.parents[2])).resolve()
S = Path(os.environ.get("PROBE_PROJECTS", Path.home() / "Desktop/开源项目"))
V = ROOT / "env/bin/python"


def execute(group, case, run_name=""):
    if (
        group not in ("airline", "erp", "memory", "context", "files", "approval", "rag", "flight")
        or not re.fullmatch("[a-z0-9_]+", case)
        or not re.fullmatch("[a-z0-9_-]*", run_name)
    ):
        raise ValueError("Unknown probe group or invalid case/suffix")
    k = group + "-" + case + run_name
    work = ROOT / "jobs" / k
    if (ROOT / "raw" / (k + ".json")).exists():
        raise FileExistsError("Result already exists. Choose another PROBE_SUFFIX.")
    work.mkdir(exist_ok=False, parents=True)
    raw = ROOT / "raw"
    raw.mkdir(exist_ok=True)
    cmd = [V, P / (group + ".py"), case]
    childenv = {
        "PROBE_ROOT": str(ROOT),
        "PYTHONDONTWRITEBYTECODE": "1",
        "PYTHON_DOTENV_DISABLED": "1",
        "OPENAI_AGENTS_DISABLE_TRACING": "1",
        "LOGFIRE_SEND_TO_LOGFIRE": "false",
        "PYDANTIC_AI_NO_VERSION_CHECK": "1",
        "PYDANTIC_AI_NO_BANNER": "1",
        "NO_PROXY": "localhost,127.0.0.1",
        "no_proxy": "localhost,127.0.0.1",
        "LANGCHAIN_TRACING_V2": "false",
        "LANGSMITH_TRACING": "false",
        "OTEL_SDK_DISABLED": "true",
    }
    if group == "flight":
        childenv["PYTHONPATH"] = str(ROOT / "upstream/flight")
    if group == "context":
        childenv["ZOO_PACKAGES"] = str(S / "dsh-context-zoo/packages")
        cmd = ["node", P / "context.mjs", case]
    if group == "memory":
        src = S / "SpecVoyage/backend"
        childenv["PYTHONPATH"] = str(src)
        cmd[0] = src / ".venv/bin/python"
    if group == "approval":
        react = os.getenv("PROBE_REACT", "react-locked")
        assert react in ("react", "react-locked")
        if os.getenv("PROBE_UNWRAP") == "1":
            childenv["PROBE_UNWRAP"] = "1"
        if os.getenv("PROBE_STRICT") == "1":
            childenv.update(PROBE_UNWRAP="1", PROBE_STRICT="1")
        cmd = [
            "node",
            "--import",
            ROOT / "upstream/react/node_modules/tsx/dist/loader.mjs",
            ROOT / "upstream" / react / "approval.ts",
            case,
        ]
    limit = {
        "context": 2,
        "erp": 1,
        "airline": 6,
        "flight": 5,
        "rag": 6,
        "memory": 2,
        "approval": 4,
        "files": 7,
    }.get(group, 5)
    env = {
        a: b
        for a, b in os.environ.items()
        if a
        in (
            "PATH",
            "HOME",
            "LANG",
            "LC_ALL",
            "SHELL",
            "USER",
            "TMPDIR",
            "CODEX_HOME",
            "SSL_CERT_FILE",
            "HTTPS_PROXY",
            "HTTP_PROXY",
            "ALL_PROXY",
        )
    }
    env.update(childenv)
    cap = limit * 22000 if limit > 4 else 60000
    e = work / ".eval"
    e.mkdir()
    (e / "config.yaml").write_text(
        f"model: gpt-6.2-sol\neffort: high\nmax_tokens: {cap}\nmax_latency_ms: {240000 if limit > 4 else 120000}\n"
    )
    print(k, "starting", flush=True)
    if group == "airline" and os.getenv("PROBE_OVERLAY"):
        overlay = Path(os.environ["PROBE_OVERLAY"])
        (e / "tool-overrides.yaml").write_bytes(overlay.read_bytes())
    start = time.monotonic()
    result = subprocess.run(
        [H / "bin/healer", "proxy", "--agent", group, "--max-calls", str(limit), "--", *cmd],
        cwd=work,
        env=env,
        text=True,
        check=False,
        capture_output=True,
    )
    wall = round(time.monotonic() - start, 3)
    rec = subprocess.run(
        [H / "bin/healer", "trace", "last", "--json"],
        cwd=work,
        env=env,
        text=True,
        check=False,
        capture_output=True,
    )
    spans = json.loads(rec.stdout)["data"] if rec.returncode == 0 else []
    data = {
        "key": k,
        "agent": group,
        "case": case,
        "wall_s": wall,
        "limit": limit,
        "exit": result.returncode,
        "spans": spans,
    }
    for line in result.stdout.splitlines():
        if line.startswith("PROBE "):
            data["observation"] = json.loads(line[6:])
    (raw / (k + ".log")).write_text(result.stdout + "\n" + result.stderr + "\n" + rec.stderr)
    (raw / (k + ".json")).write_text(json.dumps(data, ensure_ascii=False, indent=2))
    info = data.get("observation", {})
    print(
        k,
        "exit",
        result.returncode,
        "steps",
        len(spans),
        wall,
        "s",
        str(info.get("result", ""))[:205],
        str(info.get("checks", ""))[:220],
        flush=True,
    )
    if not spans or result.returncode or not info:
        print("incomplete:", result.stderr[-650:], flush=True)
        return 2
    return 0 if info.get("checks") and all(v is True for v in info["checks"].values()) else 1


if __name__ == "__main__":
    if len(sys.argv) < 3:
        sys.exit("Usage: run.py GROUP CASE [CASE ...]")
    group, *cases = sys.argv[1:]
    status = 0
    for case in cases:
        status = max(status, execute(group, case, os.getenv("PROBE_SUFFIX", "")))
        if status == 2:
            break
    sys.exit(status)
