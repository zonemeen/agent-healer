import json
import os
import re
import sqlite3
import sys
from datetime import date
from pathlib import Path

sys.path.insert(0, str(Path(os.environ["PROBE_ROOT"]) / "upstream/erp"))
import seed
from agent import SQLAgent
from demo import compare
from questions import QUESTIONS
from reference import REFERENCE

task = sys.argv[1]
i = int(task.split("_")[0])
today = date.today()
employees, salaries = seed.generate(today)
question, fields = QUESTIONS[i - 1]["nl"], QUESTIONS[i - 1]["hint"]
if task == "10_clean":
    question = "逐月核查每位雇员，有没有在职却没领到当月工资的情形？"
    fields = "覆盖入职到离职当月或当前月，含首尾。返回两列：emp_id、缺发月份（YYYY-MM）。"
    for row in employees:
        if row.get("_owed_month"):
            salaries.append(
                {
                    "emp_id": row["emp_id"],
                    "pay_date": date.fromisoformat(row["_owed_month"] + "-01"),
                    "salary": 10900,
                }
            )
if task == "4_shift":
    question = "各部门在上一自然年和本年度分别扩招了多少新人？"
    fields = "按入职日算。返回部门、当年入职数、上年入职数，不展示这两年均无新增人员的部门。"
    employees.append(
        {
            "emp_id": 200,
            "name": "样例员工",
            "department": "新增小组",
            "hire_date": today,
            "level": 4,
            "leave_date": None,
        }
    )
assert os.environ["OPENAI_BASE_URL"].startswith("http://127.0.0.1:")
sql = SQLAgent(os.environ["HEALER_MODEL"]).generate_sql(question, fields)
conn = sqlite3.connect(":memory:")
seed.create_db(conn, employees, salaries)
conn.execute("pragma query_only=on")
allowed = {sqlite3.SQLITE_SELECT, sqlite3.SQLITE_READ, sqlite3.SQLITE_FUNCTION, sqlite3.SQLITE_RECURSIVE}
conn.set_authorizer(lambda op, *args: sqlite3.SQLITE_OK if op in allowed else sqlite3.SQLITE_DENY)
ticks = 0


def stop():
    global ticks
    ticks += 1
    return int(ticks > 5000)


conn.set_progress_handler(stop, 1000)
expected = REFERENCE[i](employees, salaries, today)
error = None
try:
    actual = conn.execute(sql).fetchmany(120)
except sqlite3.Error as exc:
    actual = []
    error = str(exc)
ok, _ = compare(expected, actual, tol=0.01)
ordered = i != 9 or (ok and [v[0] for v in actual] == [v[0] for v in expected])
out = {
    "input": question,
    "hint": fields,
    "source_day": today.isoformat(),
    "result": actual,
    "expected": expected,
    "sql": sql,
    "error": error,
    "checks": {
        "executed": error is None,
        "rows_match": ok,
        "rank_order": ordered,
        "relative_dates": not bool(re.search(r"\b(?:19|20)\d{2}\b", sql)),
    },
}
print("PROBE " + json.dumps(out, ensure_ascii=False))
