"""Build the fixed, bounded cumulative-vote series used by Momentum Story."""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Optional

from .timestamps import utc_timestamp_nanoseconds


BUCKET_COUNT = 16
BUCKET_SECONDS = 30 * 60
WINDOW_SECONDS = BUCKET_COUNT * BUCKET_SECONDS
MAX_OBSERVATIONS = 48
MAX_SAFE_INTEGER = (2**53) - 1
_BUCKET_NANOSECONDS = BUCKET_SECONDS * 10**9
_WINDOW_NANOSECONDS = WINDOW_SECONDS * 10**9


def _parse_utc(value: object, label: str) -> datetime:
    if not isinstance(value, str) or not value:
        raise ValueError(f"{label} must be a non-empty ISO-8601 string.")
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as exc:
        raise ValueError(f"{label} must be a valid ISO-8601 timestamp.") from exc
    if parsed.tzinfo is None:
        raise ValueError(f"{label} must include a timezone.")
    try:
        return parsed.astimezone(timezone.utc)
    except OverflowError as exc:
        raise ValueError(f"{label} is outside the supported UTC calendar range.") from exc


def _is_safe_integer(value: object) -> bool:
    return (
        not isinstance(value, bool)
        and isinstance(value, int)
        and -MAX_SAFE_INTEGER <= value <= MAX_SAFE_INTEGER
    )


def _bucket_index_for_age(age_nanoseconds: int) -> Optional[int]:
    if age_nanoseconds > _WINDOW_NANOSECONDS or age_nanoseconds < 0:
        return None
    if age_nanoseconds == 0:
        return BUCKET_COUNT - 1
    return (_WINDOW_NANOSECONDS - age_nanoseconds) // _BUCKET_NANOSECONDS


def bucket_index_for_timestamp(current_scraped_at: str, observed_at: str) -> Optional[int]:
    """Return the fixed half-hour bucket for one observation, or ``None``."""

    current_time = _parse_utc(current_scraped_at, "current_scraped_at")
    observed_time = _parse_utc(observed_at, "observed_at")
    current_nanoseconds = utc_timestamp_nanoseconds(current_scraped_at, current_time)
    observed_nanoseconds = utc_timestamp_nanoseconds(observed_at, observed_time)
    return _bucket_index_for_age(current_nanoseconds - observed_nanoseconds)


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
    current_nanoseconds = utc_timestamp_nanoseconds(current_scraped_at, current_time)
    buckets: list[Optional[int]] = [None] * BUCKET_COUNT
    previous_nanoseconds: Optional[int] = None
    current_observation_matches = False

    for index, snapshot in enumerate(snapshots):
        if not isinstance(snapshot, dict) or set(snapshot) != {"scraped_at", "votes"}:
            raise ValueError(f"snapshots[{index}] has an invalid shape.")
        snapshot_time = _parse_utc(snapshot["scraped_at"], f"snapshots[{index}].scraped_at")
        snapshot_nanoseconds = utc_timestamp_nanoseconds(snapshot["scraped_at"], snapshot_time)
        if previous_nanoseconds is not None and snapshot_nanoseconds <= previous_nanoseconds:
            raise ValueError("Momentum observations must be strictly chronological.")
        previous_nanoseconds = snapshot_nanoseconds

        votes = snapshot["votes"]
        if not isinstance(votes, dict):
            raise ValueError(f"snapshots[{index}].votes must be an object.")
        if thread_id not in votes:
            continue

        vote_count = votes[thread_id]
        if not _is_safe_integer(vote_count):
            raise ValueError(f"snapshots[{index}] contains a non-safe vote count.")
        if snapshot_nanoseconds == current_nanoseconds:
            current_observation_matches = vote_count == current_votes

        bucket_index = _bucket_index_for_age(current_nanoseconds - snapshot_nanoseconds)
        if bucket_index is not None:
            buckets[bucket_index] = vote_count

    if not current_observation_matches:
        raise ValueError("The current observation must exist and match current_votes.")
    if buckets[-1] != current_votes:
        raise ValueError("The final Momentum bucket must equal current_votes.")

    return {"sparkline_votes": buckets}
