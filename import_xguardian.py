"""Normalize the XGuardian CS2 processed CSV to player-match JSONL."""

import argparse
import csv
import hashlib
import io
import json
import struct
import sys
import zlib
from collections import Counter
from pathlib import Path

from telemetry import EVENT_INDEX, WINDOW_TICKS

TEST_MEMBER = "home2/data1/J.Zhang/XGuardian/XGuardian/Design/dataset/Test_cleaned.csv"
TEST_COMPRESSED_BYTES = 22_203_124
TEST_CRC = 1_664_558_076
SOURCE = "xguardian-v2-test-cleaned"
REQUIRED = {"steamid", "match_id", "kill_num", "isCheater", "tick", "isFiring", "isKilling", "x", "y"}


def official_test_csv(path):
    """Verify the local ZIP member for the published v2 test CSV."""
    archive_slice = path.read_bytes()
    header = struct.unpack_from("<4s5H3L2H", archive_slice)
    signature, _, flags, method, _, _, _, _, _, name_size, extra_size = header
    name = archive_slice[30:30 + name_size].decode()
    if signature != b"PK\x03\x04" or flags & 1 or method != 8 or name != TEST_MEMBER:
        raise ValueError("input is not the official XGuardian v2 Test_cleaned.csv ZIP member")
    start = 30 + name_size + extra_size
    block = archive_slice[start:start + TEST_COMPRESSED_BYTES]
    if len(block) != TEST_COMPRESSED_BYTES:
        raise ValueError("incomplete test ZIP member")
    data = zlib.decompress(block, -15)
    if zlib.crc32(data) != TEST_CRC:
        raise ValueError("official test member CRC does not match the published archive")
    return io.TextIOWrapper(io.BytesIO(data), encoding="utf-8", newline="")


def bool_field(value):
    if value not in ("True", "False"):
        raise ValueError(f"expected True or False, got {value!r}")
    return value == "True"


def pseudonym(kind, value):
    digest = hashlib.sha256(f"aimtrace/xguardian/{kind}/{value}".encode()).hexdigest()
    return f"{kind}-{digest[:16]}"


def convert(stream, output, source=None):
    rows = csv.DictReader(stream)
    if not REQUIRED.issubset(rows.fieldnames or []):
        raise ValueError("missing published CSV fields")
    grouped = {}
    for row in rows:
        key = row["match_id"], row["steamid"]
        if not all(key) or not row["kill_num"]:
            raise ValueError("missing player, match or window identifier")
        label = int(bool_field(row["isCheater"]))
        case_label, windows = grouped.setdefault(key, (label, {}))
        if case_label != label:
            raise ValueError("conflicting player-match labels")
        x, y = int(row["x"]), int(row["y"])
        if not (0 <= x <= 1920 and 0 <= y <= 1080):
            raise ValueError("coordinates outside the paper's projection")
        # Invert Algorithm 1. The CSV quantizes x and y to integer pixels.
        angles = [int(row["tick"]), x * 360 / 1920 - 180, 90 - y * 180 / 1080,
                  bool_field(row["isFiring"])]
        window, events = windows.setdefault(row["kill_num"], ([], []))
        window.append(angles)
        if bool_field(row["isKilling"]):
            events.append(angles[0])

    counts = Counter()
    for (match, player), (label, windows) in grouped.items():
        by_event = {}
        for ordinal, (samples, events) in windows.items():
            if len(samples) != WINDOW_TICKS or len(events) != 1:
                counts["invalid_windows"] += 1
                continue
            event = events[0]
            if any(row[0] != event - EVENT_INDEX + i for i, row in enumerate(samples)):
                counts["invalid_windows"] += 1
                continue
            if event in by_event:
                if by_event[event]["samples"] != samples:
                    raise ValueError("inconsistent windows for the same player and event Tick")
                counts["duplicate_windows"] += 1
                continue
            by_event[event] = dict(event_tick=event, tick_rate=64, samples=samples,
                                   ordinal=int(ordinal))
        if not by_event:
            counts["excluded_cases"] += 1
            continue
        case = dict(match_id=pseudonym("M", match), player_id=pseudonym("P", player),
                    label=label, windows=[by_event[event] for event in sorted(by_event)])
        if source:
            case["source"] = source
        output.write(json.dumps(case, separators=(",", ":")) + "\n")
        counts["cases"] += 1
        counts["positives"] += label
        counts["windows"] += len(by_event)
    return dict(counts)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", type=Path)
    parser.add_argument("--official-test-range", action="store_true",
                        help="verify a standalone v2 Test_cleaned.csv ZIP member instead of a CSV")
    args = parser.parse_args()
    handle = official_test_csv(args.input) if args.official_test_range else args.input.open(encoding="utf-8", newline="")
    with handle as stream:
        counts = convert(stream, sys.stdout, SOURCE if args.official_test_range else None)
    print(json.dumps(counts, sort_keys=True), file=sys.stderr)


if __name__ == "__main__":
    main()
