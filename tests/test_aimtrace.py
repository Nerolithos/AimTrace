import json
import io
import math
import tempfile
import unittest
from pathlib import Path

from demo import demo_cases
from import_xguardian import convert
from research import Study, choose_threshold, confusion, evaluate, match_split
from telemetry import analyze_window, features


def telemetry(hz=64):
    return {"event_tick": 100, "tick_rate": hz,
            "samples": [[tick, 179 if tick == 37 else -179, 0, tick == 100]
                        for tick in range(37, 133)]}


class TelemetryTest(unittest.TestCase):
    def test_periodic_yaw_and_units(self):
        for hz in (64, 128):
            frames = analyze_window(telemetry(hz))["frames"]
            self.assertEqual(frames[1]["x"], 2)
            self.assertEqual(frames[1]["vx"], 2 * hz)
            self.assertEqual(frames[2]["ax"], -2 * hz ** 2)
            self.assertIsNone(frames[2]["turn"])
            self.assertEqual(frames[63]["seconds"], 0)

    def test_data_quality(self):
        for broken_kind in ("drop", "duplicate", "reverse"):
            with self.subTest(broken_kind=broken_kind):
                window = telemetry()
                if broken_kind == "drop":
                    del window["samples"][2]
                elif broken_kind == "duplicate":
                    window["samples"][2] = window["samples"][1][:]
                else:
                    window["samples"][1:3] = reversed(window["samples"][1:3])
                self.assertIn("issue", analyze_window(window))
        window = telemetry()
        window["samples"][0][1] = math.nan
        with self.assertRaises(ValueError):
            analyze_window(window)

    def test_stationary(self):
        window = telemetry()
        for sample in window["samples"]:
            sample[1] = 0
        frames = analyze_window(window)["frames"]
        self.assertEqual(set(features(frames).values()), {0.0})


class EvaluationTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.study = Study()

    def test_ties_and_zero_queue(self):
        rows = [(0.9, 0), (0.9, 1), (0.3, 0)]
        threshold = choose_threshold(rows)
        self.assertGreater(threshold, 0.9)
        self.assertEqual(confusion(rows, threshold)["tp"], 0)
        self.assertEqual(evaluate(rows, threshold)["ap"], 0.5)

    def test_split_and_budget(self):
        for case in self.study.cases.values():
            self.assertEqual(case["split"], match_split(case["match"]))
        self.assertTrue(all(case["label"] is None or match_split(case["match"]) == "test"
                            for case in self.study.queue()))
        self.assertTrue(all(model["validation"]["fpr"] <= .05
                            for model in self.study.report["metrics"].values()))

    def test_queue_report_matches_each_selected_model(self):
        queue = self.study.queue()
        for model in ("motion", "geometry"):
            for row in queue:
                expected = self.study.case_detail(self.study.cases[row["id"]], model, 0)
                self.assertEqual(row["models"][model],
                                 {"score": expected["score"], "queued": expected["queued"]})
        self.assertTrue(any(row["models"]["motion"] != row["models"]["geometry"] for row in queue))

    def test_evidence_units_input_and_reference_are_at_distinct_levels(self):
        case = next(case for case in self.study.cases.values() if case["split"] == "test" and case["valid"])
        detail = self.study.case_detail(case, "geometry", 0)
        for row in detail["contributions"]:
            self.assertAlmostEqual(row["standardized"], (row["value"] - row["center"]) / row["scale"])
            self.assertAlmostEqual(row["effect"], row["standardized"] * row["weight"] / detail["valid"])
        for row in detail["reference"]:
            self.assertEqual(row["value"], case["summary"][row["key"]])
            for label, group in row["groups"].items():
                self.assertEqual(group["count"], sum(item["valid"] > 0 and item["label"] == label
                                                     for item in self.study.queue()))
                self.assertLessEqual(group["q1"], group["median"])
                self.assertLessEqual(group["median"], group["q3"])

    def test_additive_evidence_and_abstention(self):
        case = next(case for case in self.study.cases.values() if case["label"] == 1)
        for model in self.study.models:
            windows = [self.study.case_detail(case, model, i) for i in range(len(case["windows"]))]
            logit = windows[0]["intercept"] + sum(row["effect"] for window in windows
                                                   for row in window["contributions"])
            self.assertAlmostEqual(windows[0]["score"], 1 / (1 + math.exp(-logit)))
        case = next(case for case in self.study.cases.values() if case["cohort"] == "gap")
        detail = self.study.case_detail(case, "geometry", 0)
        self.assertIn("issue", detail)
        self.assertIsNone(detail["score"])
        self.assertFalse(detail["queued"])

    def test_jsonl_input_and_mixed_tick_rate(self):
        cases = [
            case for case in demo_cases()
            if case["label"] is not None and int(case["match_id"][1:]) < 50
        ]
        cases.append({"match_id": "external", "player_id": "P", "windows": [telemetry(128)]})
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "cases.jsonl"
            path.write_text("\n".join(map(json.dumps, cases)), encoding="utf-8")
            study = Study(path)
        case = next(case for case in study.cases.values() if case["match"] == "external")
        detail = study.case_detail(case, "geometry", 0)
        self.assertFalse(study.report["synthetic"])
        self.assertIn("frames", detail)
        self.assertIn("64 Hz", detail["issue"])
        self.assertIsNone(detail["score"])

    def test_player_isolation_excludes_all_labeled_appearances(self):
        cases = list(demo_cases())
        first = cases[0]
        second = next(case for case in cases if match_split(case["match_id"]) != match_split(first["match_id"]))
        second["player_id"] = first["player_id"]
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "cases.jsonl"
            path.write_text("\n".join(map(json.dumps, cases)), encoding="utf-8")
            study = Study(path, player_disjoint=True)
        self.assertEqual(study.report["excluded_overlapping_cases"], 2)
        self.assertEqual(study.report["cross_split_players"], 0)
        self.assertFalse(any(study.visible(case) for case in study.cases.values()
                             if case["player"] == first["player_id"]))


class XGuardianImportTest(unittest.TestCase):
    def test_inverse_projection_and_window_deduplication(self):
        lines = ["steamid,match_id,kill_num,isCheater,tick,isFiring,isKilling,x,y"]
        for window in (1, 2):
            lines.extend(f"private,source,{window},True,{tick},False,{tick == 100},960,270"
                         for tick in range(37, 133))
        output = io.StringIO()
        stats = convert(io.StringIO("\n".join(lines)), output, source="fixture")
        case = json.loads(output.getvalue())
        self.assertEqual(stats["duplicate_windows"], 1)
        self.assertEqual(case["windows"][0]["samples"][63], [100, 0, 45, False])
        self.assertEqual(case["windows"][0]["ordinal"], 1)
        self.assertEqual(case["source"], "fixture")
        self.assertNotIn("private", output.getvalue())


if __name__ == "__main__":
    unittest.main()
