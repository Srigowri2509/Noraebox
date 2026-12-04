import unittest

import numpy as np

from app.scoring import calculate_score


def track(frequency: float, frames: int = 1200, leading_silence: int = 0):
    f0 = np.full(frames, frequency, dtype=np.float64)
    voiced = np.ones(frames, dtype=bool)
    if leading_silence:
        f0[:leading_silence] = np.nan
        voiced[:leading_silence] = False
    return {"f0": f0, "voiced": voiced, "reliable": voiced.copy()}


class ScoreTests(unittest.TestCase):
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


if __name__ == "__main__":
    unittest.main()
