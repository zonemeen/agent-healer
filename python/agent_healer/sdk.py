import inspect
import json
import os
import re
import sqlite3
import time
import warnings
from contextlib import closing, contextmanager
from contextvars import ContextVar
from copy import deepcopy
from functools import wraps
from pathlib import Path
from uuid import uuid4

import yaml

_scope = ContextVar("healer_scope", default=None)


def _root():
    return Path(os.environ.get("HEALER_ROOT", ".")).resolve()


def _file(name):
    root = _root()
    if Path(name).is_absolute():
        raise ValueError("Expected a workspace-relative path")
    fp = root
    for part in Path(name).parts:
        fp = fp / part
        if part in ("..", ".git") or fp.is_symlink():
            raise ValueError("Unsafe path")
    return fp


def _folder():
    directory = _file(".eval")
    directory.mkdir(mode=0o700, exist_ok=True)
    ignore = _file(".eval/.gitignore")
    if not ignore.exists() or "local.db*" not in ignore.read_text().splitlines():
        with ignore.open("a") as f:
            f.write("\nlocal.db*\n*.tmp\n")
    return directory


def _read(name, default=""):
    file = _file(name)
    return file.read_text(encoding="utf-8") if file.exists() else default


def _agent(name):
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,79}", name):
        raise ValueError("Invalid agent id")
    return name


def _serialize(obj):
    if hasattr(obj, "model_dump"):
        return obj.model_dump(mode="json")
    return str(obj)


def _mask_key(value, key):
    if isinstance(value, str):
        if value == key:
            return "<SECRET>"
        return value.replace(key, "<SECRET>") if len(key) >= 8 else value
    if isinstance(value, list):
        return [_mask_key(item, key) for item in value]
    if isinstance(value, dict):
        return {_mask_key(k, key): _mask_key(v, key) for k, v in value.items()}
    return value


def _save(span):
    if span["kind"] == "tool":
        span["ended"] = _now()
    _folder()
    db = _file(".eval/local.db")
    for suffix in ("-shm", "-wal", "-journal"):
        _file(".eval/local.db" + suffix)
    db.touch(mode=0o600, exist_ok=True)
    data = json.dumps(span, default=_serialize, ensure_ascii=False, allow_nan=False)
    key = os.getenv("HEALER_OPENAI_API_KEY")
    if key:
        span = _mask_key(json.loads(data), key)
        data = json.dumps(span, ensure_ascii=False)
    with closing(sqlite3.connect(db, timeout=5)) as conn, conn:
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute(
            "CREATE TABLE IF NOT EXISTS spans(span_id TEXT PRIMARY KEY, trace_id TEXT NOT NULL, data TEXT NOT NULL)"
        )
        conn.execute(
            "INSERT INTO spans VALUES(?,?,?)",
            (span["span_id"], span["trace_id"], data),
        )


def _record(span):
    """A failed observation must not turn a committed action into an application error."""
    try:
        _save(span)
    except Exception as error:
        if isinstance(error, (TypeError, ValueError, RecursionError)):
            try:
                fields = ("v", "kind", "source", "started", "span_id", "trace_id", "agent_id", "parent_span_id")
                _save({**{key: span[key] for key in fields}, "recording_error": True})
            except Exception:
                pass
        try:
            warnings.warn("Agent Healer could not save the full span to the local trace.", RuntimeWarning)
        except RuntimeWarning:
            pass  # A warnings-as-errors policy must not cause a caller to retry.


def _now():
    return time.time_ns() / 1_000_000


def _trace():
    return os.environ.get("HEALER_TRACE_ID") or str(uuid4())


def _span(kind, agent=None, trace=None, parent=None, **fields):
    scope = _scope.get() or {}
    return dict(
        v=1,
        kind=kind,
        source="python",
        started=_now(),
        span_id=str(uuid4()),
        agent_id=_agent(agent or scope.get("agent_id") or os.getenv("HEALER_AGENT_ID", "main")),
        trace_id=trace or scope.get("trace_id") or _trace(),
        parent_span_id=parent or scope.get("span_id"),
        **fields,
    )


def bind_prompt(agent, file):
    """Register a workspace .md or .txt prompt and return its current contents."""
    _agent(agent)
    if Path(file).suffix.lower() not in (".md", ".txt"):
        raise ValueError("Bind a .md or .txt file")
    value = _file(file).read_text().strip()
    if not value:
        raise ValueError("Empty prompt")
    _folder()
    config = _file(".eval/config.yaml")
    data = yaml.safe_load(_read(".eval/config.yaml", "{}")) or {}
    previous = data.setdefault("prompts", {}).get(agent)
    if previous and previous != str(file):
        raise ValueError("Conflicting prompt binding")
    if not previous:
        data["prompts"][agent] = str(file)
        config.write_text(yaml.safe_dump(data, allow_unicode=True, sort_keys=False))
    return value


def _prepare(agent, req):
    """Mirror the CLI's additive rule files. No arbitrary paths or executable templates."""
    payload = dict(req)
    messages = payload["messages"] = deepcopy(list(req["messages"]))
    additions = re.split(r"\n\n+", _read(f".eval/rules/{agent}.md").strip())
    user = next(
        (m.get("content") for m in reversed(messages) if isinstance(m, dict) and m.get("role") == "user"), ""
    )
    if isinstance(user, list):
        user = "\n".join(p.get("text") or "" for p in user if isinstance(p, dict))
    text = user.lower() if isinstance(user, str) else ""
    for path in sorted(_file(f".eval/skills/{agent}").glob("*/SKILL.md")):
        parts = re.split(r"^---\s*$", _read(path.relative_to(_root())), flags=re.MULTILINE)
        if len(parts) >= 3:
            # Legacy plain "on"/"off" in skill front matter are literal words.
            header = yaml.load(parts[1], Loader=yaml.BaseLoader) or {}
            trigger = header.get("trigger") if isinstance(header, dict) else None
            words = trigger if isinstance(trigger, list) else [trigger]
            if any(isinstance(w, str) and w and w.lower() in text for w in words):
                additions.append("---".join(parts[2:]).strip())
    for text in additions:
        if not text:
            continue
        systems = [
            m
            for m in messages
            if isinstance(m, dict)
            and m.get("role") in ("system", "developer")
            and isinstance(m.get("content"), str)
        ]
        if any(text in m["content"] for m in systems):
            continue
        if systems:
            systems[0]["content"] += "\n\n" + text
        else:
            messages.insert(0, {"role": "system", "content": text})
    hints = (yaml.safe_load(_read(".eval/tool-overrides.yaml", "{}")) or {}).get(agent, {})
    if req.get("tools"):
        payload["tools"] = deepcopy(list(req["tools"]))
        for tool in payload["tools"]:
            fn = tool.get("function", {})
            extra = hints.get(fn.get("name"))
            desc = fn.get("description") or ""
            if extra and extra not in desc:
                fn["description"] = (desc + "\n" + extra).strip()
    return payload


def _decorate(fn, before, after):
    @contextmanager
    def capture(args, kwargs):
        span, effective = before(args, kwargs)
        token = _scope.set(span)
        try:
            yield span, effective
        except BaseException as exc:
            span["error"] = str(exc)
            raise
        finally:
            _scope.reset(token)
            _record(span)

    if inspect.iscoroutinefunction(inspect.unwrap(fn)):

        @wraps(fn)
        async def run(*args, **kwargs):
            with capture(args, kwargs) as (span, effective):
                result = await fn(*args, **effective)
                after(span, result)
                return result
    else:

        @wraps(fn)
        def run(*args, **kwargs):
            with capture(args, kwargs) as (span, effective):
                result = fn(*args, **effective)
                after(span, result)
                return result

    return run


def _instrument(kind, fn, name, entry=False):
    def before(args, kwargs):
        span = _span(
            kind, name if kind == "agent" else None, name=name, input={"args": args, "kwargs": kwargs}
        )
        if entry:
            span["trace_id"], span["parent_span_id"] = _trace(), None
        return span, kwargs

    return _decorate(fn, before, lambda span, result: span.update(output=result))


def eval_agent(fn=None, *, name=None, entry=False):
    def register(func):
        return _instrument("agent", func, name or func.__name__, entry)

    return register if fn is None else register(fn)


def eval_tool(fn=None, *, name=None):
    def register(func):
        return _instrument("tool", func, name or func.__name__)

    return register if fn is None else register(fn)


def _snapshot(span, original, effective):
    def body(payload):
        fields = {
            k: v
            for k, v in payload.items()
            if k not in ("timeout", "extra_headers", "extra_query", "extra_body")
        }
        fields.update(payload.get("extra_body") or {})
        return json.loads(json.dumps(fields, default=_serialize))

    span["request"] = body(effective)
    base = body(original)
    if base != span["request"]:
        span["base_request"] = base


def wrap_openai(client, *, agent=None):
    """Wrap sync/async chat.completions.create. Use the proxy for streaming calls."""
    api = client.chat.completions
    if os.getenv("HEALER_PROXY_RECORD") == "1" or getattr(api.create, "_healer", False):
        return client

    def before(args, kwargs):
        if kwargs.get("stream"):
            raise ValueError("Use healer proxy to record streaming completions")
        span = _span("llm", agent)
        effective = _prepare(span["agent_id"], kwargs)
        _snapshot(span, kwargs, effective)
        return span, effective

    def after(span, result):
        try:
            capture_completion(span, result)
        except Exception:
            span["error"] = "Incomplete model turn"

    def capture_completion(span, result):
        if not hasattr(result, "choices") and hasattr(result, "parse"):
            result = result.parse()
        choice = result.choices[0]
        message = choice.message
        calls = [
            {"name": c.function.name, "arguments": c.function.arguments} for c in message.tool_calls or []
        ]
        expected = "tool_calls" if calls else "stop"
        if len(result.choices) != 1 or getattr(choice, "finish_reason", expected) != expected:
            span["error"] = "Incomplete or ambiguous model turn"
        usage = getattr(result, "usage", None)
        span["response"] = {
            "content": message.content or "",
            "calls": calls,
            "latency_ms": _now() - span["started"],
            "tokens": getattr(usage, "total_tokens", None),
            "output_tokens": getattr(usage, "completion_tokens", None),
            "cost_usd": getattr(usage, "cost_usd", None),
        }

    api.create = _decorate(api.create, before, after)
    api.create._healer = True
    return client
