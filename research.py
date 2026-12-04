"""Player-match baselines, held-out evaluation and additive evidence."""

import hashlib
import json
import math
from collections import Counter
from statistics import mean, median, pstdev, quantiles

from demo import demo_cases
from telemetry import analyze_window, features

FPR_BUDGET = 0.05
TICK_RATE = 64
COMPARISON_KEYS = ("event.vy.rms", "event.turn.rms", "event.path.efficiency")


def load_cases(path):
    digest = hashlib.sha256()
    cases = []
    with open(path, "rb") as stream:
        for number, line in enumerate(stream, 1):
            digest.update(line)
            if line.strip():
                try:
                    cases.append(json.loads(line))
                except ValueError as error:
                    raise ValueError(f"invalid JSON on line {number}") from error
    return cases, digest.hexdigest()[:16]


def match_split(match_id):
    bucket = int(hashlib.sha256(f"aimtrace-v1/{match_id}".encode()).hexdigest(), 16) % 100
    if bucket < 60:
        return "train"
    return "validation" if bucket < 80 else "test"


def prepare(raw_cases):
    prepared = {}
    for raw in raw_cases:
        if not isinstance(raw, dict):
            raise ValueError("each case must be an object")
        match, player = raw.get("match_id"), raw.get("player_id")
        label, windows = raw.get("label"), raw.get("windows")
        if not all(isinstance(value, str) and value.strip() for value in (match, player)):
            raise ValueError("match_id and player_id must be non-empty strings")
        if label is not None and (type(label) is not int or label not in (0, 1)):
            raise ValueError("label must be 0, 1, or null")
        if not isinstance(windows, list) or not windows:
            raise ValueError("windows must be a non-empty array")
        case_id = hashlib.sha256(json.dumps([match, player]).encode()).hexdigest()[:24]
        if case_id in prepared:
            raise ValueError(f"duplicate player-match {match}/{player}")
        evidence = []
        seen_events = set()
        for window in windows:
            analysis = analyze_window(window)
            event = analysis["event_tick"]
            if event in seen_events:
                raise ValueError(f"duplicate elimination {event} in {match}/{player}")
            seen_events.add(event)
            evidence.append(
                features(analysis["frames"])
                if "frames" in analysis and analysis["tick_rate"] == TICK_RATE else None
            )
        valid = [entry for entry in evidence if entry is not None]
        summary = {key: mean(entry[key] for entry in valid) for key in valid[0]} if valid else {}
        cohort = raw.get("cohort") or "未标注"
        if not isinstance(cohort, str):
            raise ValueError("cohort must be a string")
        prepared[case_id] = dict(
            id=case_id, match=match, player=player, label=label, split=match_split(match),
            cohort=cohort, windows=windows, evidence=evidence, summary=summary,
            valid=len(valid),
        )
    return prepared


def sigmoid(value):
    return 1 / (1 + math.exp(-max(-700, min(value, 700))))


class Logistic:
    def __init__(self, train, keys):
        self.keys = keys
        self.center = [mean(case["summary"][key] for case in train) for key in keys]
        self.scale = [pstdev(case["summary"][key] for case in train) or 1 for key in keys]
        self.weights = [0.0] * len(keys)
        self.bias = 0.0
        rows = [(self.standardize(case["summary"]), case["label"]) for case in train]
        for _ in range(300):
            gradient = [0.0] * len(keys)
            bias_gradient = 0.0
            for values, label in rows:
                error = sigmoid(self.bias + sum(w * x for w, x in zip(self.weights, values))) - label
                bias_gradient += error
                for index, value in enumerate(values):
                    gradient[index] += error * value
            self.bias -= 0.18 * bias_gradient / len(rows)
            for index, value in enumerate(gradient):
                self.weights[index] -= 0.18 * (value / len(rows) + 0.015 * self.weights[index])

    def standardize(self, values):
        return [(values[key] - center) / scale
                for key, center, scale in zip(self.keys, self.center, self.scale)]

    def contributions(self, values):
        return [
            {"key": key, "value": values[key], "center": center, "scale": scale,
             "standardized": standardized, "weight": weight, "effect": weight * standardized}
            for key, center, scale, weight, standardized in zip(
                self.keys, self.center, self.scale, self.weights, self.standardize(values)
            )
        ]

    def score(self, values):
        return sigmoid(self.bias + sum(row["effect"] for row in self.contributions(values)))


def confusion(rows, threshold):
    counts = Counter((label, score >= threshold) for score, label in rows)
    tn, fp, fn, tp = (counts[0, False], counts[0, True], counts[1, False], counts[1, True])
    return dict(tn=tn, fp=fp, fn=fn, tp=tp,
                fpr=fp / (tn + fp) if tn + fp else None,
                recall=tp / (tp + fn) if tp + fn else None,
                precision=tp / (tp + fp) if tp + fp else None)


def ranked_points(rows):
    """Process tied scores as one threshold to keep ranking metrics order-invariant."""
    groups = {}
    for score, label in rows:
        groups.setdefault(score, Counter())[label] += 1
    positives = sum(label for _, label in rows)
    negatives = len(rows) - positives
    tp = fp = 0
    for score, counts in sorted(groups.items(), reverse=True):
        tp += counts[1]
        fp += counts[0]
        yield score, tp / positives, fp / negatives, tp / (tp + fp)


def choose_threshold(rows):
    threshold = math.nextafter(max(score for score, _ in rows), math.inf)
    best_recall = 0
    for score, recall, fpr, _ in ranked_points(rows):
        if fpr > FPR_BUDGET:
            break
        if recall > best_recall:
            threshold, best_recall = score, recall
    return threshold


def evaluate(rows, threshold):
    previous = ap = 0.0
    curve = [[0.0, 1.0]]
    for _, recall, _, precision in ranked_points(rows):
        ap += (recall - previous) * precision
        previous = recall
        curve.append([recall, precision])
    return {**confusion(rows, threshold), "ap": ap, "pr": curve}


class Study:
    def __init__(self, path=None, player_disjoint=False):
        raw, self.version = load_cases(path) if path else (demo_cases(), "synthetic-v1")
        self.synthetic = path is None
        sources = {case.get("source") if isinstance(case.get("source"), str) else None
                   for case in raw if isinstance(case, dict)} if path else set()
        self.source = next(iter(sources)) if len(sources) == 1 else None
        self.cases = prepare(raw)
        partitions = {name: [] for name in ("train", "validation", "test")}
        for case in self.cases.values():
            if case["label"] is not None and case["valid"]:
                partitions[case["split"]].append(case)
        player_splits = {}
        for split, split_cases in partitions.items():
            for case in split_cases:
                player_splits.setdefault(case["player"], set()).add(split)
        overlap = {player for player, splits in player_splits.items() if len(splits) > 1}
        excluded = set()
        if player_disjoint:
            for split, split_cases in partitions.items():
                excluded.update(case["id"] for case in split_cases if case["player"] in overlap)
                partitions[split] = [case for case in split_cases if case["id"] not in excluded]
            self.version += "-player-disjoint"
        self.excluded = excluded
        for name, cases in partitions.items():
            if {case["label"] for case in cases} != {0, 1}:
                raise ValueError(f"{name} needs usable player-matches from both labels")

        train, validation, test = (partitions[name] for name in partitions)
        self.reference_ranges = {}
        for key in COMPARISON_KEYS:
            groups = {}
            for label in (0, 1):
                values = [case["summary"][key] for case in test if case["label"] == label]
                q1, _, q3 = quantiles(values, n=4, method="inclusive") if len(values) > 1 else values * 3
                groups[label] = dict(count=len(values), median=median(values), q1=q1, q3=q3)
            self.reference_ranges[key] = groups
        base_keys = [key for key in train[0]["summary"] if key.endswith(".rms")]
        full_keys = [key for key in train[0]["summary"] if key != "all.speed.peak"]
        self.models = {
            "motion": Logistic(train, base_keys),
            "geometry": Logistic(train, full_keys),
        }
        self.thresholds = {}
        metrics = {}
        for name in ("speed", *self.models):
            val_rows = [(self.score(name, case), case["label"]) for case in validation]
            test_rows = [(self.score(name, case), case["label"]) for case in test]
            threshold = choose_threshold(val_rows)
            self.thresholds[name] = threshold
            cohorts = {}
            for cohort in sorted({case["cohort"] for case in test if case["label"] == 0}):
                cohort_rows = [row for row, case in zip(test_rows, test)
                               if case["cohort"] == cohort and case["label"] == 0]
                cohorts[cohort] = confusion(cohort_rows, threshold)
            metrics[name] = dict(threshold=threshold, validation=confusion(val_rows, threshold),
                                 test=evaluate(test_rows, threshold), cohorts=cohorts)

        self.report = dict(
            synthetic=self.synthetic, source=self.source, version=self.version,
            budget=FPR_BUDGET, metrics=metrics, player_disjoint=player_disjoint,
            partitions={name: dict(matches=len({c["match"] for c in cases}), cases=len(cases),
                                   positive=sum(c["label"] for c in cases))
                        for name, cases in partitions.items()},
            cross_split_players=0 if player_disjoint else len(overlap),
            excluded_overlapping_cases=len(excluded),
            skipped_labeled=sum(c["label"] is not None and not c["valid"] for c in self.cases.values()),
        )

    def score(self, name, case):
        if name == "speed":
            return case["summary"]["all.speed.peak"]
        return self.models[name].score(case["summary"])

    def case_detail(self, case, model, index):
        analysis = analyze_window(case["windows"][index])
        if analysis["tick_rate"] != TICK_RATE:
            analysis["issue"] = f"模型仅评估 {TICK_RATE} Hz 窗口"
        data = case["evidence"][index]
        estimator = self.models[model]
        contribution = []
        if data:
            contribution = estimator.contributions(data)
            for row in contribution:
                row["effect"] /= case["valid"]
            contribution.sort(key=lambda row: abs(row["effect"]), reverse=True)
        threshold = self.thresholds[model]
        score = self.score(model, case) if case["valid"] else None
        priority = [
            None if window is None else sum(row["effect"] for row in estimator.contributions(window))
            / case["valid"] for window in case["evidence"]
        ]
        return dict(
            **analysis, score=score, threshold=threshold, intercept=estimator.bias,
            queued=score is not None and score >= threshold, contributions=contribution,
            valid=case["valid"], priority=priority, model=model, feature_values=data,
            reference=[dict(key=key, value=case["summary"].get(key), groups=groups)
                       for key, groups in self.reference_ranges.items()],
        )

    def queue(self):
        visible = [case for case in self.cases.values()
                   if self.visible(case)]
        visible.sort(key=lambda case: (case["valid"] > 0,
                     self.score("geometry", case) if case["valid"] else -1), reverse=True)
        rows = []
        for case in visible:
            models = {}
            for name in self.models:
                score = self.score(name, case) if case["valid"] else None
                models[name] = {"score": score, "queued": score is not None and score >= self.thresholds[name]}
            rows.append({
                **{key: case[key] for key in ("id", "match", "player", "cohort", "label", "valid")},
                "events": [window["event_tick"] for window in case["windows"]],
                "ordinals": [window.get("ordinal", index)
                             for index, window in enumerate(case["windows"], 1)],
                "score": models["geometry"]["score"], "models": models,
            })
        return rows

    def visible(self, case):
        return case["id"] not in self.excluded and (case["split"] == "test" or case["label"] is None)
