"""Deterministic offline telemetry fixtures with known pattern labels."""

import math
import random


def synthetic_window(rng, pattern, event):
    scale = rng.uniform(10, 43)
    sign = rng.choice((-1, 1))
    origin = rng.uniform(-180, 180)
    vertical = rng.uniform(-15, 15)
    center = rng.randint(51, 61)
    narrow = rng.uniform(0.55, 1.4)
    correction_strength = rng.uniform(0.0, 1.1) if pattern == "flick" else 1.0
    samples = []
    for index in range(96):
        offset = index - center
        if pattern == "abrupt":
            progress = (1 + math.tanh(offset / narrow)) / 2
            y = vertical + 0.13 * scale * progress
        else:
            width = narrow * 1.1 if pattern == "flick" else rng.uniform(0.99, 1.01) * 4.8
            progress = (1 + math.tanh(offset / width)) / 2
            correction = math.exp(-((offset - 4) / 3.7) ** 2)
            progress += correction_strength * rng.uniform(0.05, 0.12) * correction
            y = vertical + 0.13 * scale * progress + correction_strength * 0.09 * scale * correction
        yaw = (origin + sign * scale * progress + rng.gauss(0, 0.12) + 180) % 360 - 180
        pitch = y + rng.gauss(0, 0.10)
        samples.append([event + index - 63, yaw, pitch, index in (61, 63)])
    return {"event_tick": event, "tick_rate": 64, "samples": samples}


def demo_cases():
    rng = random.Random(20261127)
    for number in range(144):
        cohorts = [("tracking", 0), ("flick", 0)]
        if number % 2 == 0:
            cohorts.append(("abrupt", 1))
        for pattern, label in cohorts:
            count = rng.randint(3, 5)
            if label:
                abrupt_count = rng.randint(1, count)
                patterns = ["abrupt"] * abrupt_count + ["flick"] * (count - abrupt_count)
                rng.shuffle(patterns)
            else:
                patterns = [pattern] * count
                # A negative case can still contain an abrupt-looking window.
                if pattern == "flick" and rng.random() < 0.28:
                    patterns[rng.randrange(count)] = "abrupt"
            windows = [synthetic_window(rng, shape, 800 + index * 350)
                       for index, shape in enumerate(patterns)]
            player = f"P{number:03}-{pattern[0].upper()}"
            yield {"match_id": f"M{number:03}", "player_id": player, "label": label,
                   "cohort": pattern, "windows": windows}
    broken = synthetic_window(rng, "flick", 900)
    del broken["samples"][58]
    yield {"match_id": "QA", "player_id": "packet-gap", "label": None,
           "cohort": "gap", "windows": [broken]}
