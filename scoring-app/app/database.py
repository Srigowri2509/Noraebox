from __future__ import annotations

import io
import uuid
from datetime import datetime, timezone

import numpy as np
from sqlalchemy import JSON, DateTime, Float, Integer, LargeBinary, String, create_engine, select
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, sessionmaker


class Base(DeclarativeBase):
    pass


class ReferenceSongGraph(Base):
    __tablename__ = "scoring_reference_song_graphs"

    song_id: Mapped[int] = mapped_column(Integer, primary_key=True)
    title: Mapped[str | None] = mapped_column(String(512), nullable=True)
    pitch_blob: Mapped[bytes] = mapped_column(LargeBinary, nullable=False)
    preview_graph: Mapped[dict] = mapped_column(JSON, nullable=False)
    graph_metadata: Mapped[dict] = mapped_column(JSON, nullable=False, default=dict)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)


class CustomerPerformance(Base):
    __tablename__ = "scoring_customer_performances"

    recording_id: Mapped[str] = mapped_column(String(36), primary_key=True)
    room_id: Mapped[str] = mapped_column(String(128), index=True)
    noraebox_session_id: Mapped[str | None] = mapped_column(String(128), nullable=True, index=True)
    song_id: Mapped[int] = mapped_column(Integer, index=True)
    status: Mapped[str] = mapped_column(String(32), nullable=False)
    overall_score: Mapped[float | None] = mapped_column(Float, nullable=True)
    customer_pitch_blob: Mapped[bytes] = mapped_column(LargeBinary, nullable=False)
    comparison_graph: Mapped[dict] = mapped_column(JSON, nullable=False)
    score_details: Mapped[dict] = mapped_column(JSON, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    completed_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)


def _track_blob(track: dict) -> bytes:
    buffer = io.BytesIO()
    np.savez_compressed(
        buffer,
        f0=np.asarray(track["f0"], dtype=np.float32),
        voiced=np.asarray(track["voiced"], dtype=bool),
        reliable=np.asarray(track.get("reliable", track["voiced"]), dtype=bool),
    )
    return buffer.getvalue()


def _track_from_blob(blob: bytes) -> dict:
    with np.load(io.BytesIO(blob), allow_pickle=False) as saved:
        return {
            "f0": saved["f0"].astype(np.float64),
            "voiced": saved["voiced"].astype(bool),
            "reliable": saved["reliable"].astype(bool),
        }


def graph_preview(track: dict, step: int = 10) -> dict:
    f0 = np.asarray(track["f0"], dtype=np.float64)
    reliable = np.asarray(track.get("reliable", track["voiced"]), dtype=bool)
    indexes = np.arange(0, len(f0), max(1, step))
    values = []
    for index in indexes:
        value = f0[index]
        values.append(round(float(69 + 12 * np.log2(value / 440.0)), 3) if reliable[index] and value > 0 else None)
    return {"hop_seconds": 0.01 * step, "midi": values}


class ScoringRepository:
    def __init__(self, database_url: str):
        options = {"check_same_thread": False} if database_url.startswith("sqlite") else {}
        self.engine = create_engine(database_url, pool_pre_ping=True, connect_args=options)
        self.sessions = sessionmaker(bind=self.engine, expire_on_commit=False)

    def create_tables(self) -> None:
        Base.metadata.create_all(self.engine)

    def upsert_reference(self, song_id: int, title: str | None, track: dict, metadata: dict | None = None) -> None:
        with self.sessions.begin() as session:
            item = session.get(ReferenceSongGraph, int(song_id)) or ReferenceSongGraph(song_id=int(song_id))
            item.title = title
            item.pitch_blob = _track_blob(track)
            item.preview_graph = graph_preview(track)
            item.graph_metadata = metadata or {}
            item.updated_at = datetime.now(timezone.utc)
            session.add(item)

    def load_reference(self, song_id: int) -> dict | None:
        with self.sessions() as session:
            item = session.get(ReferenceSongGraph, int(song_id))
            if not item:
                return None
            track = _track_from_blob(item.pitch_blob)
            track.update({"title": item.title, "hop_seconds": 0.01})
            return track

    def reference_details(self, song_id: int) -> dict | None:
        with self.sessions() as session:
            item = session.get(ReferenceSongGraph, int(song_id))
            if not item:
                return None
            return {
                "song_id": item.song_id,
                "title": item.title,
                "graph": item.preview_graph,
                "metadata": item.graph_metadata,
                "updated_at": item.updated_at.isoformat(),
            }

    def save_performance(self, state: dict, customer: dict, result: dict, status: str) -> None:
        now = datetime.now(timezone.utc)
        with self.sessions.begin() as session:
            item = session.get(CustomerPerformance, state["recording_id"]) or CustomerPerformance(
                recording_id=state["recording_id"],
                created_at=datetime.fromisoformat(state["created_at"]),
            )
            item.room_id = str(state["room_id"])
            item.noraebox_session_id = state.get("noraebox_session_id")
            item.song_id = int(state["song_id"])
            item.status = status
            item.overall_score = result.get("overall_score")
            item.customer_pitch_blob = _track_blob(customer)
            item.comparison_graph = result.get("graph") or {"customer": graph_preview(customer)}
            item.score_details = result
            item.completed_at = now
            session.add(item)

    def performance_details(self, recording_id: str) -> dict | None:
        try:
            uuid.UUID(recording_id)
        except ValueError:
            return None
        with self.sessions() as session:
            item = session.get(CustomerPerformance, recording_id)
            if not item:
                return None
            return {
                "recording_id": item.recording_id,
                "room_id": item.room_id,
                "session_id": item.noraebox_session_id,
                "song_id": item.song_id,
                "status": item.status,
                "overall_score": item.overall_score,
                "graph": item.comparison_graph,
                "score_details": item.score_details,
                "completed_at": item.completed_at.isoformat(),
            }

    def session_summary(self, session_id: str) -> dict:
        with self.sessions() as session:
            items = session.scalars(
                select(CustomerPerformance)
                .where(
                    CustomerPerformance.noraebox_session_id == str(session_id),
                    CustomerPerformance.status == "completed",
                    CustomerPerformance.overall_score.is_not(None),
                )
                .order_by(CustomerPerformance.completed_at.asc())
            ).all()
            performances = [
                {
                    "recording_id": item.recording_id,
                    "song_id": item.song_id,
                    "score": round(float(item.overall_score), 2),
                    "completed_at": item.completed_at.isoformat(),
                }
                for item in items
            ]
            scores = [item["score"] for item in performances]
            average = round(sum(scores) / len(scores), 2) if scores else None
            return {
                "session_id": str(session_id),
                "song_count": len(scores),
                "average_score": average,
                "performances": performances,
            }
