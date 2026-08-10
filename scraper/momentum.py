"""Build the fixed, bounded cumulative-vote series used by Momentum Story."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Optional


BUCKET_COUNT = 16
BUCKET_SECONDS = 30 * 60
WINDOW_SECONDS = BUCKET_COUNT * BUCKET_SECONDS
MAX_OBSERVATIONS = 48
MAX_SAFE_INTEGER = (2**53) - 1


def _parse_utc(value: object, label: str) -> datetime:
    if not isinstance(value, str) or not value:
        raise ValueError(f"{label} must be a non-empty ISO-8601 string.")
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as exc:
        raise ValueError(f"{label} must be a valid ISO-8601 timestamp.") from exc
    if parsed.tzinfo is None:
        raise ValueError(f"{label} must include a timezone.")
    return parsed.astimezone(timezone.utc)


def _is_safe_integer(value: object) -> bool:
    return (
        not isinstance(value, bool)
        and isinstance(value, int)
        and -MAX_SAFE_INTEGER <= value <= MAX_SAFE_INTEGER
    )


def bucket_index_for_timestamp(current_scraped_at: str, observed_at: str) -> Optional[int]:
    """Return the fixed half-hour bucket for one observation, or ``None``."""

    current_time = _parse_utc(current_scraped_at, "current_scraped_at")
    observed_time = _parse_utc(observed_at, "observed_at")
    window_start = current_time - timedelta(seconds=WINDOW_SECONDS)
    if observed_time < window_start or observed_time > current_time:
        return None
    if observed_time == current_time:
        return BUCKET_COUNT - 1
    elapsed_seconds = (observed_time - window_start).total_seconds()
    return int(elapsed_seconds // BUCKET_SECONDS)


def build_momentum_story(
    thread_id: str,
    current_votes: int,
    current_scraped_at: str,
    snapshots: list[dict],
) -> dict:
    """Build one exact sixteen-slot story from compact vote observations.

    The input remains the existing schema-version-1 state shape. Missing thread
    IDs contribute no value, so gaps are never carried forward.
    """

    if not isinstance(thread_id, str) or not thread_id:
        raise ValueError("thread_id must be a non-empty string.")
    if not _is_safe_integer(current_votes):
        raise ValueError("current_votes must be a safe integer.")
    if not isinstance(snapshots, list):
        raise ValueError("snapshots must be a list.")
    if len(snapshots) > MAX_OBSERVATIONS:
        raise ValueError(f"Momentum history cannot exceed {MAX_OBSERVATIONS} observations.")

    current_time = _parse_utc(current_scraped_at, "current_scraped_at")
    buckets: list[Optional[int]] = [None] * BUCKET_COUNT
    previous_time: Optional[datetime] = None
    current_observation_matches = False

    for index, snapshot in enumerate(snapshots):
        if not isinstance(snapshot, dict) or set(snapshot) != {"scraped_at", "votes"}:
            raise ValueError(f"snapshots[{index}] has an invalid shape.")
        snapshot_time = _parse_utc(snapshot["scraped_at"], f"snapshots[{index}].scraped_at")
        if previous_time is not None and snapshot_time <= previous_time:
            raise ValueError("Momentum observations must be strictly chronological.")
        previous_time = snapshot_time

        votes = snapshot["votes"]
        if not isinstance(votes, dict):
            raise ValueError(f"snapshots[{index}].votes must be an object.")
        if thread_id not in votes:
            continue

        vote_count = votes[thread_id]
        if not _is_safe_integer(vote_count):
            raise ValueError(f"snapshots[{index}] contains a non-safe vote count.")
        if snapshot_time == current_time:
            current_observation_matches = vote_count == current_votes

        bucket_index = bucket_index_for_timestamp(current_scraped_at, snapshot["scraped_at"])
        if bucket_index is not None:
            buckets[bucket_index] = vote_count

    if not current_observation_matches:
        raise ValueError("The current observation must exist and match current_votes.")
    if buckets[-1] != current_votes:
        raise ValueError("The final Momentum bucket must equal current_votes.")

    return {"sparkline_votes": buckets}
