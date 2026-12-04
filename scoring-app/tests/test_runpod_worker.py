import base64
import io
import unittest

import numpy as np

from runpod_worker import _audio_bytes, _encode_track, _extension, handler


class RunPodWorkerUnitTests(unittest.TestCase):
    def test_audio_base64_is_validated(self):
        raw = b"small-audio-payload"
        payload = {"audio_base64": base64.b64encode(raw).decode("ascii")}
        self.assertEqual(_audio_bytes(payload), raw)

    def test_missing_audio_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "audio_url or audio_base64"):
            _audio_bytes({})

    def test_extension_selection(self):
        self.assertEqual(_extension("audio/mp4"), ".m4a")
        self.assertEqual(_extension("audio/wav"), ".wav")
        self.assertEqual(_extension("audio/webm"), ".webm")

    def test_track_encoding_round_trip(self):
        track = {
            "f0": np.asarray([220.0, np.nan, 440.0]),
            "voiced": np.asarray([True, False, True]),
            "reliable": np.asarray([True, False, True]),
        }
        encoded = _encode_track(track)
        with np.load(io.BytesIO(base64.b64decode(encoded)), allow_pickle=False) as saved:
            np.testing.assert_allclose(saved["f0"][[0, 2]], [220.0, 440.0])
            np.testing.assert_array_equal(saved["voiced"], track["voiced"])

    def test_unknown_action_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "Unsupported action"):
            handler({"input": {"action": "unknown"}})


if __name__ == "__main__":
    unittest.main()
