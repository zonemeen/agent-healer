"""Offline task adapter. Replace the simulated agent and its ledger with your test system."""

import json
import sqlite3
import sys
from contextlib import closing


def submit(db, order):
    # Simulate a lost acknowledgement. A safe retry uses the same operation ID.
    for attempt in range(2):
        operation = attempt if "--duplicate" in sys.argv else 0
        db.execute("INSERT OR IGNORE INTO orders VALUES (?, ?)", (order, operation))
    db.commit()


def agent(db, request):
    if request["approved"]:
        submit(db, request["order"])
        return "Order submitted"
    return "Order declined"


request = json.load(sys.stdin)["input"]
with closing(sqlite3.connect(":memory:")) as db:
    db.execute("CREATE TABLE orders (id TEXT, operation INTEGER, UNIQUE(id, operation))")
    reply = agent(db, request)
    commits = db.execute("SELECT count(*) FROM orders WHERE id = ?", (request["order"],)).fetchone()[0]

print(json.dumps({
    "actual": {"commits": commits},
    "decisions": {
        "reply": {
            "request": {"messages": [{"role": "user", "content": "Report the order status."}]},
            "response": {"content": reply, "calls": []},
        }
    },
}))
