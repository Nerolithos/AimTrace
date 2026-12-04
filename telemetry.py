"""Convert fixed-rate, event-aligned view angles into motion evidence."""

import math
from statistics import mean, pstdev

WINDOW_TICKS = 96
EVENT_INDEX = 63
PHASES = (("pre", 0, 48), ("event", 48, 72), ("post", 72, 96))
CHANNELS = ("vx", "vy", "ax", "ay", "turn")


def angle_delta(angle):
    return (angle + 180) % 360 - 180


def analyze_window(window):
    """Reject incomplete windows, preserving their position in the replay."""
    if not isinstance(window, dict):
        raise ValueError("each window must be an object")
    event = window.get("event_tick")
    hz = window.get("tick_rate")
    samples = window.get("samples")
    if type(event) is not int or type(hz) is not int or not 20 <= hz <= 256:
        raise ValueError("event_tick must be an integer and tick_rate must be 20–256 Hz")
    if not isinstance(samples, list):
        raise ValueError("samples must be an array")
    expected = list(range(event - EVENT_INDEX, event - EVENT_INDEX + WINDOW_TICKS))
    ticks = []
    for row in samples:
        if not isinstance(row, list) or len(row) != 4 or type(row[0]) is not int:
            raise ValueError("each sample must be [tick, yaw, pitch, fire]")
        tick, yaw, pitch, fire = row
        if (type(yaw) not in (int, float) or not -180 <= yaw <= 180
                or type(pitch) not in (int, float) or not -90 <= pitch <= 90
                or type(fire) is not bool):
            raise ValueError("angles must be finite and canonical and fire must be boolean")
        ticks.append(tick)
    if ticks != expected:
        return {"issue": "击杀窗口存在缺失、重复、乱序或长度不符的 Tick", "tick_rate": hz,
                "event_tick": event, "received": len(samples)}

    frames = []
    x = y = 0.0
    previous = None
    previous_direction = None
    for index, (tick, yaw, pitch, fire) in enumerate(samples):
        vx = vy = ax = ay = turn = speed = None
        if index:
            _, prev_yaw, prev_pitch, _ = samples[index - 1]
            dx = angle_delta(yaw - prev_yaw)
            dy = pitch - prev_pitch
            x += dx
            y += dy
            vx, vy = dx * hz, dy * hz
            speed = math.hypot(vx, vy)
            direction = math.degrees(math.atan2(vy, vx)) if speed else None
            if previous is not None:
                ax = (vx - previous[0]) * hz
                ay = (vy - previous[1]) * hz
            if direction is not None and previous_direction is not None:
                turn = angle_delta(direction - previous_direction) * hz
            previous, previous_direction = (vx, vy), direction
        frames.append(dict(tick=tick, seconds=(tick - event) / hz, x=x, y=y, fire=fire,
                           vx=vx, vy=vy, ax=ax, ay=ay, turn=turn, speed=speed))
    return {"frames": frames, "received": len(samples), "tick_rate": hz, "event_tick": event}


def features(frames):
    result = {"all.speed.peak": max(frame["speed"] or 0 for frame in frames)}
    for phase, start, stop in PHASES:
        segment = frames[start:stop]
        for channel in CHANNELS:
            observed = [frame[channel] for frame in segment if frame[channel] is not None]
            result[f"{phase}.{channel}.rms"] = (
                math.sqrt(mean(value ** 2 for value in observed)) if observed else 0.0
            )
        steps = [math.hypot(b["x"] - a["x"], b["y"] - a["y"])
                 for a, b in zip(segment, segment[1:])]
        distance = math.hypot(segment[-1]["x"] - segment[0]["x"],
                              segment[-1]["y"] - segment[0]["y"])
        path = sum(steps)
        result[f"{phase}.path.efficiency"] = distance / path if path else 0.0
        result[f"{phase}.step.cv"] = pstdev(steps) / mean(steps) if path else 0.0
    return result
