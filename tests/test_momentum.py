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
