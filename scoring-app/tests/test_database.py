import numpy as np

from app.database import ScoringRepository


def test_reference_and_customer_graphs_round_trip(tmp_path):
    repository = ScoringRepository(f"sqlite:///{(tmp_path / 'test.db').as_posix()}")
    repository.create_tables()
    track = {
        "f0": np.array([220.0, 221.0, np.nan, 440.0]),
        "voiced": np.array([True, True, False, True]),
        "reliable": np.array([True, True, False, True]),
    }
    repository.upsert_reference(12, "Test song", track, {"source": "test"})
    loaded = repository.load_reference(12)
    assert loaded["title"] == "Test song"
    assert np.allclose(loaded["f0"][[0, 1, 3]], track["f0"][[0, 1, 3]])

    state = {
        "recording_id": "02dcbcb4-3741-4dbc-9e44-c3fe19031cee",
        "room_id": "room-1",
        "noraebox_session_id": "session-1",
        "song_id": 12,
        "created_at": "2026-11-27T00:00:00+00:00",
    }
    result = {"overall_score": 91.5, "graph": {"time_seconds": [0], "customer_midi": [57], "reference_midi": [57]}}
    repository.save_performance(state, track, result, "completed")
    saved = repository.performance_details(state["recording_id"])
    assert saved["overall_score"] == 91.5
    assert saved["graph"] == result["graph"]

    second_state = {
        **state,
        "recording_id": "cdd0953e-4f03-4588-9654-2479b9e038a8",
        "song_id": 13,
    }
    second_result = {**result, "overall_score": 68.5}
    repository.save_performance(second_state, track, second_result, "completed")

    summary = repository.session_summary("session-1")
    assert summary["song_count"] == 2
    assert summary["average_score"] == 80.0
    assert [item["song_id"] for item in summary["performances"]] == [12, 13]
