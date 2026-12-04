import tempfile
import unittest
from pathlib import Path

from app.store import RecordingStore


class StoreTests(unittest.TestCase):
    def test_create_and_idempotent_segment_upsert(self):
        with tempfile.TemporaryDirectory() as temporary:
            store = RecordingStore(Path(temporary))
            state = store.create({"room_id": "room-1", "song_id": 7, "mime_type": "audio/webm"})
            segment = {"sequence": 0, "path": "a.webm", "status": "received"}
            store.upsert_segment(state["recording_id"], segment)
            segment["status"] = "processed"
            store.upsert_segment(state["recording_id"], segment)
            loaded = store.get(state["recording_id"])
            self.assertEqual(len(loaded["segments"]), 1)
            self.assertEqual(loaded["segments"][0]["status"], "processed")

            self.assertTrue(store.update_result_if_active(state["recording_id"], {"overall_score": 70}))
            store.update(state["recording_id"], status="completed", result={"overall_score": 94})
            self.assertFalse(store.update_result_if_active(state["recording_id"], {"overall_score": 63}))
            self.assertEqual(store.get(state["recording_id"])["result"]["overall_score"], 94)


if __name__ == "__main__":
    unittest.main()
