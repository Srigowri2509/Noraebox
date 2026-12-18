import unittest

import numpy as np

from app.scoring import calculate_score, score_title


def track(frequency: float, frames: int = 1200, leading_silence: int = 0):
    f0 = np.full(frames, frequency, dtype=np.float64)
    voiced = np.ones(frames, dtype=bool)
    if leading_silence:
        f0[:leading_silence] = np.nan
        voiced[:leading_silence] = False
    return {"f0": f0, "voiced": voiced, "reliable": voiced.copy()}


class ScoreTests(unittest.TestCase):
    def test_score_titles_use_session_average_boundaries(self):
        self.assertEqual(score_title(29.99), "Rookie")
        self.assertEqual(score_title(30), "Rising Star")
        self.assertEqual(score_title(50), "Performer")
        self.assertEqual(score_title(60), "Superstar")
        self.assertEqual(score_title(70), "Elite")
        self.assertEqual(score_title(80), "Grandmaster")
        self.assertEqual(score_title(90), "Legend")

    def test_identical_tracks_score_near_100(self):
        result = calculate_score(track(440.0), track(440.0))
        self.assertGreater(result["overall_score"], 99)
        self.assertEqual(result["within_50_cents_percent"], 100.0)

    def test_one_semitone_error_is_reported(self):
        reference = track(440.0)
        customer = track(440.0 * 2 ** (1 / 12))
        result = calculate_score(customer, reference)
        self.assertAlmostEqual(result["median_absolute_pitch_error_cents"], 100, delta=0.2)
        self.assertLess(result["pitch_score"], 70)

    def test_leading_silence_is_excluded_from_scoring(self):
        customer = track(440.0, frames=1500, leading_silence=300)
        reference = track(440.0, frames=1700, leading_silence=500)

        result = calculate_score(customer, reference)

        self.assertGreater(result["overall_score"], 99)
        self.assertEqual(result["alignment"]["customer_vocal_start_seconds"], 3.0)
        self.assertEqual(result["alignment"]["reference_vocal_start_seconds"], 5.0)
        self.assertEqual(result["graph"]["time_seconds"][0], 0.0)

    def test_single_pitch_blip_does_not_set_vocal_start(self):
        customer = track(440.0, frames=1500, leading_silence=300)
        customer["f0"][20] = 440.0
        customer["voiced"][20] = True
        customer["reliable"][20] = True

        result = calculate_score(customer, track(440.0, frames=1200))

        self.assertEqual(result["alignment"]["customer_vocal_start_seconds"], 3.0)

    def test_studio_reference_match_normalizes_separation_artifacts_to_100(self):
        reference = track(440.0, frames=2000)
        customer = track(440.0, frames=2000)
        customer["f0"][::20] = 440.0 * 2 ** (3 / 12)
        customer["voiced"][10::20] = False
        customer["reliable"][10::20] = False
        customer["f0"][10::20] = np.nan

        result = calculate_score(customer, reference)

        self.assertLess(result["raw_overall_score"], 100)
        self.assertEqual(result["overall_score"], 100.0)
        self.assertTrue(result["reference_match_normalized"])


if __name__ == "__main__":
    unittest.main()
