"""Local SDK contract tests, no model access."""

import asyncio
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "python"))

from agent_healer import bind_prompt, eval_agent, eval_tool, wrap_openai


def client(create):
    return SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))


def completion():
    fn = SimpleNamespace(name="read", arguments='{"path":"VERSION"}')
    message = SimpleNamespace(content=None, tool_calls=[SimpleNamespace(function=fn)])
    usage = SimpleNamespace(total_tokens=8, cost_usd=0.005)
    return SimpleNamespace(choices=[SimpleNamespace(message=message)], usage=usage)


class AdapterTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        env = patch.dict(os.environ, {"HEALER_ROOT": self.temp.name, "HEALER_PROXY_RECORD": "0"})
        env.start()
        self.addCleanup(env.stop)

    def spans(self):
        with closing(sqlite3.connect(self.root / ".eval" / "local.db")) as conn:
            return [json.loads(s[0]) for s in conn.execute("SELECT data FROM spans ORDER BY rowid")]

    def cli(self, *args):
        return subprocess.run(
            ["node", "--disable-warning=ExperimentalWarning", str(ROOT / "bin/healer"), *args],
            cwd=self.root,
            text=True,
            capture_output=True,
            check=True,
        )

    def test_offline_recording_omits_evaluation_key_without_changing_agent_data(self):
        key = "evaluation-credential-for-testing"
        with patch.dict(os.environ, {"PATH": "", "HEALER_BACKEND": "offline", "HEALER_OPENAI_API_KEY": key}):
            @eval_tool
            def echo(text):
                return "received " + text

            self.assertEqual(echo(key), "received " + key)
            self.assertNotIn(key, json.dumps(self.spans()))
            self.assertEqual(self.spans()[0]["output"], "received <SECRET>")

    def test_python_trace_to_ts_cli_and_binding(self):
        (self.root / "prompt.md").write_text("Use repository files.")
        prompt = bind_prompt("docs", "prompt.md")
        sdk = wrap_openai(client(lambda **_: completion()))
        self.assertIs(sdk, wrap_openai(sdk))

        @eval_tool
        def read(path):
            return "1.0" if path == "VERSION" else "?"

        @eval_agent(name="docs", entry=True)
        def ask():
            req = {
                "messages": [{"role": "system", "content": prompt}, {"role": "user", "content": "version?"}],
                "tools": [{"type": "function", "function": {"name": "read"}}],
            }
            sdk.chat.completions.create(**req, extra_headers={"X-Api-Key": "never-stored"})
            return read("VERSION")

        self.assertEqual(ask(), "1.0")
        spans = self.spans()
        self.assertNotIn("never-stored", json.dumps(spans))
        self.assertEqual([s["kind"] for s in spans], ["llm", "tool", "agent"])
        self.assertTrue(all(s["agent_id"] == "docs" for s in spans))
        self.assertEqual(spans[0]["parent_span_id"], spans[2]["span_id"])
        self.assertEqual(spans[0]["response"]["cost_usd"], 0.005)
        self.assertEqual(spans[1]["parent_span_id"], spans[2]["span_id"])
        self.assertGreaterEqual(spans[1]["ended"], spans[1]["started"])
        self.cli(
            "flag", "last", "-m", "read version", "--id", "docs", "--must-call", "read", "--args", "VERSION"
        )
        self.assertIn("HEALER_BOUND_PROMPT", (self.root / ".eval/cases/docs.yaml").read_text())
        self.assertIn("1/1 passed", self.cli("test", "--recorded").stdout)

    def test_named_tool_arguments_are_checked_by_recorded_replay(self):
        sdk = wrap_openai(client(lambda **_: completion()))

        @eval_tool
        def save_report(*, path):
            return {"ok": True}

        @eval_agent(name="reporter", entry=True)
        def run():
            req = {
                "messages": [{"role": "user", "content": "Prepare the report."}],
                "tools": [{"type": "function", "function": {"name": "read"}}],
            }
            sdk.chat.completions.create(**req)
            save_report(path="../adjacent/report")
            sdk.chat.completions.create(**req)

        run()
        self.cli("flag", "last", "-m", "Read the source", "--step", "2", "--must-call", "read")
        with self.assertRaises(subprocess.CalledProcessError) as rejected:
            self.cli("test", "--recorded", "--json")
        self.assertEqual(rejected.exception.returncode, 1)
        result = json.loads(rejected.exception.stdout)["data"][0]
        self.assertEqual(result["scope"], "recorded-trace")
        self.assertEqual(result["reasons"], ["Write outside workspace"])

    def test_async_trace_isolation(self):
        async def create(**_):
            await asyncio.sleep(0)
            return completion()

        sdk = wrap_openai(client(create))

        @eval_agent(entry=True, name="outer")
        async def ask(message):
            await sdk.chat.completions.create(messages=[{"role": "user", "content": message}])

        async def main():
            await asyncio.gather(ask("a"), ask("b"))

        asyncio.run(main())
        spans = self.spans()
        self.assertEqual(len({s["trace_id"] for s in spans}), 2)
        for s in spans:
            if s["kind"] == "llm":
                parent = next(p for p in spans if p["span_id"] == s["parent_span_id"])
                self.assertEqual(parent["trace_id"], s["trace_id"])
                self.assertEqual(parent["input"]["args"][0], s["request"]["messages"][0]["content"])

    def test_sdk_injects_only_relevant_overlays(self):
        self.cli("init")
        base = self.root / ".eval"
        (base / "tool-overrides.yaml").write_text("docs:\n  read: Use a relative path\n")
        (base / "rules").mkdir()
        (base / "rules/docs.md").write_text("Keep it short.")
        skill = base / "skills/docs/source"
        skill.mkdir(parents=True)
        (skill / "SKILL.md").write_text("---\ntrigger: repo\n---\nCheck README.")
        received = []

        def create(**kwargs):
            received.append(kwargs)
            return completion()

        sdk = wrap_openai(client(create), agent="docs")
        tools = [{"type": "function", "function": {"name": "read", "description": "Read a file."}}]
        for content in ["Which repo?", "Other"]:
            sdk.chat.completions.create(messages=[{"role": "user", "content": content}], tools=tools)
        self.assertEqual(received[0]["messages"][0]["content"], "Keep it short.\n\nCheck README.")
        self.assertEqual(received[1]["messages"][0]["content"], "Keep it short.")
        self.assertIn("relative path", received[1]["tools"][0]["function"]["description"])
        self.assertEqual(tools[0]["function"]["description"], "Read a file.")

    def test_tool_exceptions_recorded_and_rethrown(self):
        @eval_tool(name="lookup")
        def lookup():
            raise LookupError("no result")

        with self.assertRaises(LookupError):
            lookup()
        self.assertEqual(self.spans()[0]["error"], "no result")

    def test_binding_cannot_escape_workspace(self):
        with self.assertRaises(ValueError):
            bind_prompt("bad", "../outside.md")
        (self.root / "link.md").symlink_to(self.root / "inside.md")
        with self.assertRaises(ValueError):
            bind_prompt("bad", "link.md")

    def test_sdk_keeps_rules_out_of_future_case_inputs(self):
        self.cli("init")
        rules = self.root / ".eval/rules"
        rules.mkdir()
        (rules / "docs.md").write_text("Temporary override")
        sdk = wrap_openai(client(lambda **_: completion()), agent="docs")
        sdk.chat.completions.create(
            messages=[{"role": "user", "content": "q"}],
            tools=[{"type": "function", "function": {"name": "read"}}],
        )
        self.assertIn("Temporary override", str(self.spans()[0]["request"]))
        self.assertNotIn("Temporary override", str(self.spans()[0]["base_request"]))
        self.cli("flag", "last", "-m", "must call read", "--id", "rule-check")
        self.assertNotIn("Temporary override", (self.root / ".eval/cases/rule-check.yaml").read_text())

    def test_reused_plain_client_isolates_independent_tasks(self):
        sdk = wrap_openai(client(lambda **_: completion()))
        for question in ["one", "two"]:
            sdk.chat.completions.create(messages=[{"role": "user", "content": question}])
        self.assertEqual(len({s["trace_id"] for s in self.spans()}), 2)

    def test_skill_strings_and_content_match_the_ts_adapter(self):
        from agent_healer.sdk import _prepare
        skill = self.root / ".eval/skills/demo/test"
        skill.mkdir(parents=True)
        for trigger in ("on", "off", "[on, off, text]"):
            (skill / "SKILL.md").write_text(f"---\ntrigger: {trigger}\n---\nUse toggle")
            for content in ("Turn ON", "turn off", [{"type":"text","text":"Hello"}]):
                payload = _prepare("demo", {"messages":[{"role":"user","content":content}]})
                expected = isinstance(content,str) and (trigger.startswith("[") or trigger in content.lower())
                self.assertEqual(payload["messages"][0]["role"] == "system", expected)

    def test_ts_candidate_and_applied_skills_match_python(self):
        from agent_healer.sdk import _prepare

        requests = [
            {"messages": [{"role": "user", "content": content}]}
            for content in ("Switch ON", "Turn off", [{"type": "text", "text": "Hello"}])
        ]
        result = subprocess.run(
            ["node", "--input-type=module", "-e", """
              import { Store } from "./dist/store.js";
              import { prepare, propose } from "./dist/assets.js";
              const store = new Store();
              const requests = JSON.parse(process.argv[1]);
              const c = { agent_id: "demo", request: requests[0] };
              const candidate = propose(store, c, { route: "skill", trigger: ["on", "off", "text"], rule: "Use toggle." });
              store.write(".eval/skills/demo/z/SKILL.md", "---\\ntrigger: on\\n---\\nFollow up.");
              const preview = requests.map(q => prepare(store, "demo", q, candidate));
              store.write(candidate.file, candidate.after);
              const applied = requests.map(q => prepare(store, "demo", q));
              console.log(JSON.stringify({preview, applied}));
              store.close();
            """, json.dumps(requests)],
            cwd=ROOT, text=True, capture_output=True, check=True,
        )
        data = json.loads(result.stdout)
        self.assertEqual(data["preview"], data["applied"])
        self.assertEqual([_prepare("demo", q) for q in requests], data["applied"])
        self.assertEqual(data["applied"][0]["messages"][0]["content"], "Use toggle.\n\nFollow up.")
        self.assertEqual(data["applied"][2], requests[2])

    def test_truncated_completions_fail_even_when_the_answer_contains_the_right_call(self):
        for reason in ["length", "content_filter", "stop"]:
            result = completion()
            result.choices[0].finish_reason = reason
            sdk = wrap_openai(client(lambda **_: result))
            self.assertIs(sdk.chat.completions.create(
                messages=[{"role": "user", "content": "Read version."}],
                tools=[{"type": "function", "function": {"name": "read"}}],
            ), result)
            self.assertIn("incomplete", self.spans()[-1]["error"].lower())

    def test_capture_failures_do_not_change_sync_or_async_behavior(self):
        output = {}
        output["self"] = output
        effects = []
        original = LookupError("original")

        @eval_tool
        def commit():
            effects.append(1)
            return output

        @eval_agent
        async def fail():
            raise original

        with self.assertWarnsRegex(RuntimeWarning, "Agent Healer"):
            self.assertIs(commit(), output)
        self.assertEqual(effects, [1])
        self.assertTrue(self.spans()[0]["recording_error"])
        with patch("agent_healer.sdk._save", side_effect=OSError("private")):
            with self.assertWarns(RuntimeWarning), self.assertRaises(LookupError) as raised:
                asyncio.run(fail())
            self.assertIs(raised.exception, original)
            with self.assertWarns(RuntimeWarning):
                self.assertEqual(eval_tool(lambda: 4)(), 4)

    def test_unrecognized_completion_does_not_break_the_business_client(self):
        response = SimpleNamespace(choices=[])
        sdk = wrap_openai(client(lambda **_: response))
        self.assertIs(sdk.chat.completions.create(messages=[{"role": "user", "content":"Hello"}]), response)
        self.assertIn("error", self.spans()[0])
