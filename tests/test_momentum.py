"""Executable contract fixtures for the bounded Momentum vote history."""

import json
import sys
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT))

from scraper.momentum import (  # noqa: E402
    BUCKET_COUNT,
    MAX_OBSERVATIONS,
    bucket_index_for_timestamp,
    build_momentum_story,
)


FIXTURE_PATH = Path(__file__).resolve().parent / "fixtures" / "momentum_cases.json"
FIXTURE = json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))
CURRENT = datetime.fromisoformat(FIXTURE["current_scraped_at"].replace("Z", "+00:00"))


def _iso_at(offset_seconds):
    return (CURRENT + timedelta(seconds=offset_seconds)).astimezone(timezone.utc).isoformat().replace(
        "+00:00", "Z"
    )


def _snapshots(case):
    return [
        {"scraped_at": _iso_at(item["offset_seconds"]), "votes": item["votes"]}
        for item in case["observations"]
    ]


class TestMomentumFixtureGate(unittest.TestCase):
    def test_nanosecond_history_remains_chronological_and_matches_current(self):
        current = "2026-10-05T12:00:00.000000002Z"
        self.assertEqual(
            build_momentum_story("1", 2, current, [
                {"scraped_at": "2026-10-05T12:00:00.000000001Z", "votes": {"1": 1}},
                {"scraped_at": current, "votes": {"1": 2}},
            ]),
            {"sparkline_votes": [None] * 15 + [2]},
        )
        for observed in ("2026-10-05T12:00:00.000000001Z", "2026-10-05T12:00:00.000000003Z"):
            with self.subTest(observed=observed), self.assertRaisesRegex(ValueError, "current observation"):
                build_momentum_story("1", 2, current, [{"scraped_at": observed, "votes": {"1": 2}}])

    def test_nanosecond_duplicates_and_reversal_are_rejected(self):
        for first, second in (
            ("2026-10-05T12:00:00.0000001Z", "2026-10-05T12:00:00.000000100+00:00"),
            ("2026-10-05T12:00:00.000000002Z", "2026-10-05T12:00:00.000000001Z"),
        ):
            with self.subTest(first=first, second=second), self.assertRaisesRegex(ValueError, "strictly chronological"):
                build_momentum_story("1", 2, second, [
                    {"scraped_at": first, "votes": {"1": 1}},
                    {"scraped_at": second, "votes": {"1": 2}},
                ])

    def test_every_fixed_boundary_has_nanosecond_before_at_and_after_coverage(self):
        current = "2026-10-05T12:00:00.000000001Z"
        whole_current = datetime(2026, 10, 5, 12, tzinfo=timezone.utc)
        for boundary_index in range(BUCKET_COUNT + 1):
            boundary = whole_current + timedelta(seconds=-8 * 60 * 60 + boundary_index * 30 * 60)
            prefix = boundary.isoformat().replace("+00:00", "")
            for fraction, expected in (
                ("000000000", None if boundary_index == 0 else boundary_index - 1),
                ("000000001", 15 if boundary_index == 16 else boundary_index),
                ("000000002", None if boundary_index == 16 else boundary_index),
            ):
                with self.subTest(boundary=boundary_index, fraction=fraction):
                    self.assertEqual(bucket_index_for_timestamp(current, prefix + "." + fraction + "Z"), expected)

    def test_nanosecond_buckets_preserve_calendar_extrema_and_offsets(self):
        for current, observed, expected in (
            ("0001-01-01T04:00:00.000000001Z", "0001-01-01T00:00:00Z", 7),
            ("0001-01-01T04:00:00.000000001Z", "0001-01-01T00:00:00.000000001Z", 8),
            ("9999-12-31T23:59:59.999999999Z", "9999-12-31T23:29:59.999999998Z", 14),
            ("9999-12-31T23:59:59.999999999Z", "9999-12-31T23:29:59.999999999Z", 15),
            ("2026-10-05T12:00:00.000000001Z", "2026-10-05T13:00:00.000000001+01:00", 15),
        ):
            with self.subTest(current=current, observed=observed):
                self.assertEqual(bucket_index_for_timestamp(current, observed), expected)

    def test_exact_timestamp_utility_preserves_clock_formats_without_using_offset_fraction(self):
        from scraper.timestamps import utc_timestamp_nanoseconds

        def nanoseconds(value):
            parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
            if parsed.tzinfo is None:
                parsed = parsed.replace(tzinfo=timezone.utc)
            return utc_timestamp_nanoseconds(value, parsed.astimezone(timezone.utc))

        reference = nanoseconds("2026-10-05T12:00:00.123456789Z")
        for value in (
            "2026-10-05t12:00:00.123456789+00:00",
            "2026-10-05 12:00:00,123456789+00:00",
            "20261005T120000.123456789+0000",
            "2026-10-05T120000,123456789Z",
            "2026-10-05T13:00:00.123456789+01:00",
            "2026-10-05T12:00:00.123456789",
        ):
            with self.subTest(value=value):
                self.assertEqual(nanoseconds(value), reference)
        self.assertEqual(
            nanoseconds("2026-10-05T12:00:00.123456789+01:00:00.654321987"),
            nanoseconds("2026-10-05T10:59:59.469135789Z"),
        )
        self.assertEqual(
            nanoseconds("2026-10-05T12:00:00+01:00:00.123456789"),
            nanoseconds("2026-10-05T10:59:59.876544Z"),
        )
        self.assertEqual(nanoseconds("1970-01-01T00:00:00.000000001Z"), 1)
        self.assertEqual(nanoseconds("1969-12-31T23:59:59.999999999Z"), -1)
        self.assertEqual(nanoseconds("0001-01-01T00:00:00Z"), -62135596800 * 10**9)
        self.assertEqual(nanoseconds("9999-12-31T23:59:59.999999999Z"), 253402300800 * 10**9 - 1)

    def test_timezone_normalization_overflow_is_a_validation_error(self):
        for stamp in ("0001-01-01T00:00:00+01:00", "9999-12-31T23:59:59-01:00"):
            with self.subTest(stamp=stamp), self.assertRaisesRegex(ValueError, "current_scraped_at"):
                bucket_index_for_timestamp(stamp, stamp)

    def test_window_near_minimum_calendar_date_preserves_fixed_buckets(self):
        current = "0001-01-01T04:00:00Z"
        self.assertEqual(bucket_index_for_timestamp(current, "0001-01-01T00:00:00Z"), 8)
        self.assertEqual(bucket_index_for_timestamp(current, current), 15)
        self.assertIsNone(bucket_index_for_timestamp(current, "0001-01-01T04:00:01Z"))
        self.assertEqual(
            build_momentum_story("1", 2, current, [
                {"scraped_at": "0001-01-01T00:00:00Z", "votes": {"1": 1}},
                {"scraped_at": current, "votes": {"1": 2}},
            ]),
            {"sparkline_votes": [None] * 8 + [1] + [None] * 6 + [2]},
        )

    def test_every_fixed_boundary_has_before_at_and_after_coverage(self):
        for boundary_index in FIXTURE["boundary_indexes"]:
            boundary_offset = -(8 * 60 * 60) + boundary_index * (30 * 60)
            with self.subTest(boundary=boundary_index, position="before"):
                expected = None if boundary_index == 0 else boundary_index - 1
                self.assertEqual(
                    bucket_index_for_timestamp(FIXTURE["current_scraped_at"], _iso_at(boundary_offset - 1)),
                    expected,
                )
            with self.subTest(boundary=boundary_index, position="at"):
                expected = 15 if boundary_index == 16 else boundary_index
                self.assertEqual(
                    bucket_index_for_timestamp(FIXTURE["current_scraped_at"], _iso_at(boundary_offset)),
                    expected,
                )
            with self.subTest(boundary=boundary_index, position="after"):
                expected = None if boundary_index == 16 else boundary_index
                self.assertEqual(
                    bucket_index_for_timestamp(FIXTURE["current_scraped_at"], _iso_at(boundary_offset + 1)),
                    expected,
                )

    def test_hand_calculated_stories_match_all_fixtures(self):
        for case in FIXTURE["cases"]:
            with self.subTest(case=case["name"]):
                story = build_momentum_story(
                    FIXTURE["thread_id"],
                    case["current_votes"],
                    FIXTURE["current_scraped_at"],
                    _snapshots(case),
                )
                self.assertEqual(story, {"sparkline_votes": case["expected"]})
                self.assertEqual(len(story["sparkline_votes"]), BUCKET_COUNT)
                self.assertEqual(story["sparkline_votes"][-1], case["current_votes"])

    def test_story_serialization_is_deterministic(self):
        case = FIXTURE["cases"][0]
        story = build_momentum_story(
            FIXTURE["thread_id"],
            case["current_votes"],
            FIXTURE["current_scraped_at"],
            _snapshots(case),
        )
        self.assertEqual(
            json.dumps(story, separators=(",", ":")),
            '{"sparkline_votes":[null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,7]}',
        )

    def test_duplicate_observation_time_is_rejected(self):
        snapshots = [
            {"scraped_at": FIXTURE["current_scraped_at"], "votes": {FIXTURE["thread_id"]: 7}},
            {"scraped_at": FIXTURE["current_scraped_at"], "votes": {FIXTURE["thread_id"]: 7}},
        ]
        with self.assertRaisesRegex(ValueError, "strictly chronological"):
            build_momentum_story(
                FIXTURE["thread_id"], 7, FIXTURE["current_scraped_at"], snapshots
            )

    def test_current_observation_must_exist_and_match_public_votes(self):
        with self.assertRaisesRegex(ValueError, "current observation"):
            build_momentum_story(
                FIXTURE["thread_id"],
                8,
                FIXTURE["current_scraped_at"],
                [{"scraped_at": FIXTURE["current_scraped_at"], "votes": {FIXTURE["thread_id"]: 7}}],
            )

    def test_input_remains_bounded_to_private_state_limit(self):
        snapshots = [
            {
                "scraped_at": _iso_at(-MAX_OBSERVATIONS + index),
                "votes": {FIXTURE["thread_id"]: index},
            }
            for index in range(MAX_OBSERVATIONS + 1)
        ]
        with self.assertRaisesRegex(ValueError, "48"):
            build_momentum_story(
                FIXTURE["thread_id"], 48, FIXTURE["current_scraped_at"], snapshots
            )


if __name__ == "__main__":
    unittest.main()
