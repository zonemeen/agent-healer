"""LangChain / LangGraph public callback adapter with optional ChatOpenAI instrumentation."""

import os
from contextvars import ContextVar
from functools import wraps

from langchain_core.callbacks import BaseCallbackHandler
from langchain_core.messages import convert_to_openai_messages

from .sdk import _agent, _now, _prepare, _record, _snapshot, _span, _trace


class HealerCallback(BaseCallbackHandler):
    run_inline = True
    raise_error = True

    def __init__(self, agent=None):
        self.agent = _agent(agent or os.getenv("HEALER_AGENT_ID", "main"))
        self.pending = {}
        self.current = ContextVar("healer_model_call", default=None)

    def instrument(self, model):
        """For ChatOpenAI, also inject local patches and preserve the actual tool schema."""
        if os.getenv("HEALER_PROXY_RECORD") == "1":
            return model

        def wrap(resource):
            original = resource.create

            @wraps(original)
            def create(**kwargs):
                payload = _prepare(self.agent, kwargs)
                span = self.current.get()
                if span:
                    _snapshot(span, kwargs, payload)
                return original(**payload)

            resource.create = create

        for client in (model.client, model.async_client):
            if client is not None:
                wrap(client)
        return model

    def _begin(self, kind, run_id, parent, **fields):
        parent_span = self.pending.get(parent)
        trace = parent_span["trace_id"] if parent_span else _trace()
        span = _span(kind, self.agent, trace, str(parent) if parent else None, **fields)
        span.update(source="langchain", span_id=str(run_id))
        self.pending[run_id] = span
        return span

    def on_chain_start(self, serialized, inputs, *, run_id, parent_run_id=None, **kwargs):
        name = kwargs.get("name") or (serialized or {}).get("name") or "chain"
        self._begin("node", run_id, parent_run_id, name=name, input=inputs)

    def on_tool_start(self, serialized, input_str, *, run_id, parent_run_id=None, **kwargs):
        self._begin(
            "tool",
            run_id,
            parent_run_id,
            name=(serialized or {}).get("name", "tool"),
            input=kwargs.get("inputs") or input_str,
        )

    def on_chat_model_start(self, serialized, messages, *, run_id, parent_run_id=None, **kwargs):
        if os.getenv("HEALER_PROXY_RECORD") == "1":
            return
        params = kwargs.get("invocation_params", {})
        request = {
            k: params[k]
            for k in ("model", "tools", "tool_choice", "temperature", "response_format")
            if k in params
        }
        request["messages"] = convert_to_openai_messages(messages[0])
        self.current.set(self._begin("llm", run_id, parent_run_id, request=request))

    def on_llm_end(self, response, *, run_id, **kwargs):
        span = self.pending.pop(run_id, None)
        self.current.set(None)
        if not span:
            return
        try:
            self._capture_completion(span, response)
        except Exception:
            span["recording_error"] = True
        _record(span)

    @staticmethod
    def _capture_completion(span, response):
        msg = response.generations[0][0].message
        body = convert_to_openai_messages(msg)
        calls = [t["function"] for t in body.get("tool_calls", [])]
        reason = (getattr(msg, "response_metadata", None) or {}).get("finish_reason")
        if len(response.generations) != 1 or len(response.generations[0]) != 1:
            span["error"] = "Ambiguous model turn"
        elif reason is not None and reason != ("tool_calls" if calls else "stop"):
            span["error"] = "Incomplete model turn"
        span["response"] = {
            "content": body.get("content") or "",
            "calls": calls,
            "latency_ms": _now() - span["started"],
            "tokens": (msg.usage_metadata or {}).get("total_tokens"),
            "output_tokens": (msg.usage_metadata or {}).get("output_tokens"),
            "cost_usd": (msg.usage_metadata or {}).get("cost_usd"),
        }

    def on_chain_end(self, outputs, *, run_id, **kwargs):
        span = self.pending.pop(run_id, None)
        if span:
            _record(dict(span, output=outputs))

    def on_tool_end(self, output, *, run_id, **kwargs):
        self.on_chain_end(output, run_id=run_id)

    def on_chain_error(self, error, *, run_id, **kwargs):
        span = self.pending.pop(run_id, None)
        if span:
            _record(dict(span, error=str(error)))

    on_llm_error = on_tool_error = on_chain_error
