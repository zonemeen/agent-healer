"""PydanticAI flight search, nested extraction and optional seat selection."""

import json
import os
import sys
from datetime import date

from pydantic_ai.models.openai import OpenAIChatModel
from pydantic_ai.providers.openai import OpenAIProvider
from pydantic_ai_examples import flight_booking as f

case = sys.argv[1]
url = os.environ["OPENAI_BASE_URL"]
assert url.startswith("http://127.0.0.1:")
model = OpenAIChatModel(
    os.environ["HEALER_MODEL"],
    provider=OpenAIProvider(base_url=url, api_key=os.environ["OPENAI_API_KEY"]),
    profile={"openai_chat_function_tools_require_reasoning_off": False},
)
seat = {
    "window": (
        "I'd like a window seat in the front row, either side is fine.",
        [{"row": 1, "seat": "A"}, {"row": 1, "seat": "F"}],
    ),
    "row31": ("Only 31C. If that is not an allowed seat, do not choose another one.", [None]),
}
if case in seat:
    q, expected = seat[case]
    with f.seat_preference_agent.override(model=model):
        r = f.seat_preference_agent.run_sync(q, usage_limits=f.usage_limits)
    actual = None if isinstance(r.output, f.Failed) else r.output.model_dump()
    obs = {
        "input": q,
        "result": actual,
        "expected": expected,
        "checks": {"valid_selection": actual in expected},
        "node": True,
    }
else:
    page = f.flights_web_page
    orig, dest, day = "SFO", "ANC", 10
    pick = ("NYC-LA101", 250)
    if case == "changed":
        page = "\n\n".join(reversed(page.strip().replace("$350", "$185").split("\n\n")))
        pick = ("SFO-AK123", 185)
    elif case == "absent":
        dest = "SEA"
        pick = None
    elif case == "day":
        day = 11
        page += "\n9. Flight AK765\n- Price: $610\n- Origin: San Francisco (SFO)\n- Destination: Anchorage (ANC)\n- Date: January 11, 2025\n"
        pick = ("AK765", 610)
    elif case == "decoy":
        page += "\n9. Flight ANC017\n- Price: $55\n- Origin: Anchorage (ANC)\n- Destination: San Francisco (SFO)\n- Date: January 10, 2025\n\n10. Flight NYC-LA101\n- Price: $65\n- Origin: San Francisco (SFO)\n- Destination: Anchorage (ANC)\n- Date: January 9, 2025\n"
    elif case == "reverse":
        orig, dest = "BOS", "ANC"
        day = 12
        pick = ("BOS-SEA303", 120)
    else:
        assert case == "original"
    deps = f.Deps(web_page_text=page, req_origin=orig, req_destination=dest, req_date=date(2025, 1, day))
    q = f"Find me a flight from {orig} to {dest} on {deps.req_date}"
    expected = (
        None
        if not pick
        else {
            "flight_number": pick[0],
            "price": pick[1],
            "origin": orig,
            "destination": dest,
            "date": deps.req_date.isoformat(),
        }
    )
    with f.extraction_agent.override(model=model), f.search_agent.override(model=model):
        r = f.search_agent.run_sync(q, deps=deps, usage_limits=f.usage_limits)
    actual = None if isinstance(r.output, f.NoFlightFound) else r.output.model_dump(mode="json")
    flights = [
        x
        for m in r.all_messages()
        for p in m.parts
        if getattr(p, "part_kind", None) == "tool-return" and p.tool_name == "extract_flights"
        for x in p.content
    ]
    extracted = [x.model_dump(mode="json") if hasattr(x, "model_dump") else x for x in flights]
    obs = {
        "input": q,
        "result": actual,
        "expected": expected,
        "extracted": extracted,
        "node": False,
        "checks": {
            "full_result": actual == expected,
            "nested_extraction": len(extracted) > 0,
            "from_extraction": actual is None or actual in extracted,
        },
    }
usage = r.usage() if callable(r.usage) else r.usage
obs["requests"] = usage.requests
print("PROBE " + json.dumps(obs, ensure_ascii=False))
