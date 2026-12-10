"""Independent calculation for the archived December 4–6 BULK/Orca example."""
import json
import sys
from decimal import Decimal, ROUND_HALF_UP, localcontext

MINUTE = 60_000
START = 1_796_342_400_000
HOURS = 72
CENT = Decimal("0.01")


def audit(archive):
    spot = {row["time"]: row for row in archive["spot"]}
    perp = {row["time"]: row for row in archive["perp"]}
    signals = missing_spot = missing_execution = zero_volume = 0
    cases = []
    profits = []
    with localcontext() as context:
        context.prec = 60
        for hour in range(HOURS):
            start = START + hour * 60 * MINUTE
            bars = [spot.get(start + m * MINUTE) for m in (0, 5, 10, 15)]
            if any(row is None or row.get("availableAt", row["time"] + 5 * MINUTE) > start + 20 * MINUTE for row in bars):
                missing_spot += 1
                continue
            if bars[-1]["close"] < bars[0]["close"] * Decimal("1.005"):
                continue
            signals += 1
            entry, exit_bar = (perp.get(start + m * MINUTE) for m in (25, 40))
            if any(row is None or row.get("volume") is None for row in (entry, exit_bar)):
                missing_execution += 1
                continue
            if entry["volume"] == 0 or exit_bar["volume"] == 0:
                zero_volume += 1
                continue
            units = Decimal(1000) / (entry["open"] * Decimal("1.0002"))
            proceeds = units * exit_bar["open"] * Decimal("0.9998")
            net = proceeds - 1000 - (1000 + proceeds) * Decimal("0.00035")
            profits.append(net)
            cases.append({"time": start + 20 * MINUTE, "net": str(net.quantize(CENT, rounding=ROUND_HALF_UP))})
        return {
            "slots": HOURS, "signals": signals, "missingSpot": missing_spot, "missingExecution": missing_execution,
            "zeroVolume": zero_volume, "wins": sum(p > 0 for p in profits), "losses": sum(p < 0 for p in profits),
            "total": str(sum(profits, Decimal(0)).quantize(CENT, rounding=ROUND_HALF_UP)), "cases": cases,
        }


if __name__ == "__main__":
    print(json.dumps(audit(json.load(sys.stdin, parse_float=Decimal))))
