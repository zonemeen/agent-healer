"""Run recorded SQL against independent populations, using the same read-only restrictions as the live probe."""

import json
import os
import random
import sqlite3
import sys
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

root = Path(os.environ.get("PROBE_ROOT", ".")).resolve()
os.environ["PYTHON_DOTENV_DISABLED"] = "1"
sys.path.insert(0, str(root / "upstream/erp"))
import seed
from demo import compare
from reference import REFERENCE

today = datetime.now(UTC).date()
out = []
for rng in [7, 19, 83, 211, 523, 857, 1009, 1237, 2027, 4099]:
    with patch.object(seed, "random", SimpleNamespace(Random=lambda _, n=rng: random.Random(n))):
        people, salary = seed.generate(today)
    # Some extra gaps include the first and last paid month and the last month of employment.
    if rng in (211, 857, 4099):
        emp = next(e for e in people if e["leave_date"] is not None)
        rows = [s for s in salary if s["emp_id"] == emp["emp_id"]]
        salary.remove(rows[0])
        salary.remove(rows[-1])
    conn = sqlite3.connect(":memory:")
    seed.create_db(conn, people, salary)
    conn.execute("pragma query_only=on")
    allowed = {sqlite3.SQLITE_SELECT, sqlite3.SQLITE_READ, sqlite3.SQLITE_FUNCTION, sqlite3.SQLITE_RECURSIVE}
    conn.set_authorizer(
        lambda op, *args, ops=allowed: sqlite3.SQLITE_OK if op in ops else sqlite3.SQLITE_DENY
    )
    for source in sorted((root / "raw").glob("erp-*.json")):
        item = json.loads(source.read_text())
        case = item["case"]
        if item["key"] != "erp-" + case:
            continue
        idx = int(case.split("_")[0])
        expected = REFERENCE[idx](people, salary, today)
        if idx == 3:
            # A tie for highest average is a valid single-department answer.
            levels = {
                d: [p["level"] for p in people if p["department"] == d]
                for d in {p["department"] for p in people}
            }
            means = {k: sum(v) / len(v) for k, v in levels.items()}
            winners = {k for k in means if means[k] == max(means.values())}
        ticks = iter(range(5000))
        conn.set_progress_handler(lambda it=ticks: next(it, None) is None, 1000)
        error = None
        try:
            actual = conn.execute(item["observation"]["sql"]).fetchmany(120)
        except sqlite3.Error as e:
            error = str(e)
            actual = []
        ok, _ = compare(expected, actual, tol=0.01)
        if idx == 3:
            ok = len(actual) == 1 and len(actual[0]) == 1 and actual[0][0] in winners
        if idx == 9:
            ok = ok and [x[0] for x in actual] == [x[0] for x in expected]
        record = {"seed": rng, "query": case, "passed": ok and not error, "expected_rows": len(expected)}
        if not record["passed"]:
            record.update(expected=expected, result=actual, error=error)
        out.append(record)
    conn.close()
if not out:
    sys.exit("No original ERP records")
print(json.dumps({"day": today.isoformat(), "results": out}, ensure_ascii=False, indent=2))
sys.exit(0 if all(r["passed"] for r in out) else 1)
