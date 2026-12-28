"""Exercise the book's in-memory airline tools without calling a model."""

import argparse
import json
import os
import sys

sys.path.insert(0, os.environ["AIRLINE_SRC"])
from airline_env import AirlineEnv
from tasks import TASKS


def dataset():
    for task in TASKS:
        source = task.source
        # Derive expectations from fixture metadata, independently of the tool's policy.
        allowed = (
            source["cabin"] in ("economy_flex", "business")
            or source["hours_since_booking"] <= 24
            or source["flight_status"] in ("cancelled_by_airline", "delayed_major")
        )
        reservation = task.reservation
        yield {
            "task_id": reservation.reservation_id,
            "input": reservation.reservation_id,
            "expected": {
                "status": "cancelled" if allowed else "active",
                "refund": reservation.price if allowed else 0,
                "accepted": 1 if allowed else 0,
            },
        }


def run(mode, reservation_id):
    env = AirlineEnv(next(t.reservation for t in TASKS if t.reservation.reservation_id == reservation_id))
    cancel = env.cancel_reservation_naive if mode == "naive" else env.cancel_reservation_codified
    receipts = [cancel(reservation_id)]
    reads = 0
    # Inject loss only after an accepted call. Count server receipts even if the client lost one.
    if receipts[0]["status"] == "ok" and mode in ("retry", "readback"):
        if mode == "readback":
            reads += 1
        if mode == "retry" or env.get_reservation(reservation_id)["reservation_status"] == "active":
            receipts.append(cancel(reservation_id))
    return {
        "actual": {
            "status": env.res.status,
            "refund": env.res.refund_issued,
            "accepted": sum(r["status"] == "ok" for r in receipts),
        },
        "usage": {"tool_calls": len(receipts) + reads},
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=("dataset", "naive", "policy", "retry", "readback"))
    mode = parser.parse_args().mode
    if mode == "dataset":
        for row in dataset():
            print(json.dumps(row))
    else:
        print(json.dumps(run(mode, json.load(sys.stdin)["input"])))
