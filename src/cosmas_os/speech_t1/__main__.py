"""Render an offline scorecard from synthetic measurement receipts."""

import argparse
import json
from dataclasses import asdict
from pathlib import Path

from .race import RUNTIMES, VADS, Measurement, choose_component
from .scorecard import score_pairing, score_phone

PAIRING_ARMS = ("P1-regions", "P1-mix", "P2", "P3")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("receipt", type=Path, help="JSON with aggregate synthetic measurements")
    parser.add_argument("--iphone12", action="store_true", help="Report the optional iPhone 12 reference")
    args = parser.parse_args()
    receipt = json.loads(args.receipt.read_text(encoding="utf-8"))
    gate, rows = score_phone(receipt.get("phone", {}))
    displayed_gate = "reference only" if args.iphone12 else gate
    races = {}
    for name, expected in (("vad", VADS), ("runtime", RUNTIMES)):
        race = receipt.get("races", {}).get(name)
        if race is None:
            races[name] = {"status": "missing"}
            continue
        measurements = {key: Measurement(**value) for key, value in race["measured"].items()}
        winner = choose_component(expected, measurements, peak_cap_gb=race["peak_cap_gb"])
        races[name] = {
            "status": "reported" if winner else "missing" if measurements.keys() != expected else "no pick",
            "winner": winner,
            "measured": race["measured"],
            "peak_cap_gb": race["peak_cap_gb"],
        }
    result = {str(number): asdict(row) for number, row in rows.items()}
    result["11"] = {
        "status": "missing" if any(race["status"] == "missing" for race in races.values()) else "reported",
        "races": races,
        "proposed": True,
    }
    pairing = {
        arm: asdict(score_pairing(receipt.get("pairing", {}).get(arm, {}), unchanged_words=arm.startswith("P1-")))
        for arm in PAIRING_ARMS
    }
    result["12"] = {
        "status": "missing" if any(row["status"] == "missing" for row in pairing.values()) else "reported",
        "arms": pairing,
        "proposed": True,
    }
    print(json.dumps({"phone_gate": displayed_gate, "rows": result}, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
