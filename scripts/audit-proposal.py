"""Independent calculation for the archived December 4–6 BULK/Orca example."""
import json
import sys
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP, localcontext

MINUTE = 60_000
START = 1_796_342_400_000
HOURS = 72
CENT = Decimal("0.01")
STEP = 5 * MINUTE


def source_decimal(value):
    if isinstance(value, bool):
        raise ValueError("A boolean is not a candle number")
    number = Decimal(value)
    if not number.is_finite():
        raise ValueError("Non-finite candle number")
    return number


def source_series(body, spot, cutoff):
    payload = json.loads(body, parse_float=Decimal)
    rows = payload["data"]["attributes"]["ohlcv_list"] if spot else payload
    if not isinstance(rows, list):
        raise ValueError("Invalid source candle list")
    bars, conflicts = {}, set()
    for row in rows:
        try:
            if isinstance(row, list):
                time, opening, high, low, close = row[:5]
                volume = row[5] if len(row) > 5 else None
                time = source_decimal(time) * (1000 if spot else 1)
            elif not spot and isinstance(row, dict):
                if (any(row.get(k) not in (None, "SOL-USD") for k in ("s", "symbol"))
                        or any(row.get(k) not in (None, "5m") for k in ("i", "interval"))
                        or row.get("isFinal", True) is not True):
                    continue
                time, opening, high, low, close = (row[k] for k in ("t", "o", "h", "l", "c"))
                time = source_decimal(time)
                if ((row.get("T") is not None and source_decimal(row["T"]) != time + STEP)
                        or row.get("availableAt", time + STEP) != time + STEP):
                    continue
                volume = row.get("v")
                if row.get("n") is not None:
                    count = source_decimal(row["n"])
                    if count < 0 or count != count.to_integral_value() or (not count and volume is not None and source_decimal(volume) != 0):
                        continue
                    if not count:
                        volume = 0
            else:
                continue
            if not (START <= time < START + HOURS * 60 * MINUTE and time % STEP == 0 and time + STEP <= cutoff):
                continue
            opening, high, low, close = map(source_decimal, (opening, high, low, close))
            volume = None if volume is None else source_decimal(volume)
            if not (0 < low <= min(opening, close) <= max(opening, close) <= high) or (volume is not None and volume < 0):
                continue
        except (KeyError, ValueError, TypeError, InvalidOperation):
            continue
        bar = {"time": int(time), "open": opening, "high": high, "low": low, "close": close, "volume": volume}
        if time in bars and bar != bars[time]:
            conflicts.add(time)
        bars[time] = bar
    return {time: bar for time, bar in bars.items() if time not in conflicts}


def audit(archive):
    if "sourceResponses" in archive:
        bodies = archive["sourceResponses"]
        cutoff = archive.get("knownThrough", archive["fetchedAt"])
        spot = source_series(bodies["spot"], True, cutoff)
        perp = source_series(bodies["perp"], False, cutoff)
    else:
        # Legacy archives provide the numeric tokens in their stored candles.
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
            with localcontext() as threshold:
                opening = Decimal(bars[0]["close"])
                threshold.prec = max(context.prec, len(opening.as_tuple().digits) + 4)
                if bars[-1]["close"] < opening * Decimal("1.005"):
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
