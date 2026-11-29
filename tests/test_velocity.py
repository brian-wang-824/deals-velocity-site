"""Unit tests for velocity enrichment from compact vote observations."""

import sys
import unittest
from datetime import datetime
from fractions import Fraction
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from scraper.velocity import enrich_deals_with_velocity, compute_velocity, _velocity_label


def _deal(thread_id, votes, **overrides):
    value = {
        "thread_id": thread_id,
        "title": f"Deal {thread_id}",
        "url": f"https://slickdeals.net/f/{thread_id}",
        "store": "Amazon",
        "price": "$10.00",
        "original_price": "$20.00",
        "votes": votes,
        "comments": 1,
        "views": 100,
        "posted_label": None,
        "posted_time": None,
        "posted_time_source": None,
        "found_by": None,
        "is_new": False,
        "image_url": None,
    }
    value.update(overrides)
    return value


def _snapshot(scraped_at, **votes):
    return {"scraped_at": scraped_at, "votes": votes}


class TestEnrichDealsWithVelocity(unittest.TestCase):
    def test_nanosecond_observations_select_the_actual_previous_and_first_votes(self):
        current = "2026-10-05T12:00:00.000000003Z"
        deal = enrich_deals_with_velocity([_deal("1", 4)], current, [
            _snapshot("2026-10-05T12:00:00.000000001Z", **{"1": 1}),
            _snapshot("2026-10-05T12:00:00.000000002Z", **{"1": 2}),
            _snapshot(current, **{"1": 4}),
        ])[0]
        self.assertEqual(deal["vote_delta"], 2)
        self.assertEqual(deal["recent_velocity"], 120.0)
        self.assertEqual(deal["lifetime_velocity"], 180.0)
        self.assertEqual(deal["momentum_story"]["sparkline_votes"][-1], 4)

    def test_enrichment_rates_use_exact_elapsed_time_across_microsecond_boundaries(self):
        votes = 36_000_000_000
        current = "2026-10-05T13:00:00Z"
        deal = enrich_deals_with_velocity([_deal("1", votes)], current, [
            _snapshot("2026-10-05T12:00:00.999999999Z", **{"1": 0}),
            _snapshot(current, **{"1": votes}),
        ])[0]
        expected = round(float(Fraction(votes * 3_600_000_000_000, 3_599_000_000_001)), 2)
        self.assertEqual(deal["recent_velocity"], expected)
        self.assertEqual(deal["lifetime_velocity"], expected)
        self.assertEqual(deal["vote_delta"], votes)

    def test_enrichment_minimum_minute_floor_is_preserved_at_nanosecond_boundaries(self):
        votes = 36_000_000_000
        for current, elapsed_ns in (
            ("2026-10-05T12:00:59.999999999Z", 60_000_000_000),
            ("2026-10-05T12:01:00Z", 60_000_000_000),
            ("2026-10-05T12:01:00.000000001Z", 60_000_000_001),
        ):
            with self.subTest(current=current):
                deal = enrich_deals_with_velocity([_deal("1", votes)], current, [
                    _snapshot("2026-10-05T12:00:00Z", **{"1": 0}),
                    _snapshot(current, **{"1": votes}),
                ])[0]
                expected = round(float(Fraction(votes * 3_600_000_000_000, elapsed_ns)), 2)
                self.assertEqual(deal["recent_velocity"], expected)
                self.assertEqual(deal["lifetime_velocity"], expected)

    def test_empty_current_deals_returns_empty_list(self):
        self.assertEqual(enrich_deals_with_velocity([], "2026-06-22T12:00:00Z", []), [])

    def test_first_ever_snapshot_has_no_velocity_yet(self):
        scraped_at = "2026-06-22T12:00:00Z"
        enriched = enrich_deals_with_velocity(
            [_deal("1", 10)], scraped_at, [_snapshot(scraped_at, **{"1": 10})]
        )
        self.assertEqual(len(enriched), 1)
        self.assertIsNone(enriched[0]["recent_velocity"])
        self.assertIsNone(enriched[0]["lifetime_velocity"])
        self.assertIsNone(enriched[0]["vote_delta"])
        self.assertIsNone(enriched[0]["velocity_label"])
        self.assertEqual(
            enriched[0]["momentum_story"],
            {"sparkline_votes": [None] * 15 + [10]},
        )

    def test_velocity_computed_between_two_snapshots(self):
        scraped_at = "2026-06-22T13:00:00Z"
        snapshots = [
            _snapshot("2026-06-22T12:00:00Z", **{"1": 10}),
            _snapshot(scraped_at, **{"1": 22}),
        ]
        deal = enrich_deals_with_velocity([_deal("1", 22)], scraped_at, snapshots)[0]
        self.assertEqual(deal["vote_delta"], 12)
        self.assertEqual(deal["recent_velocity"], 12.0)
        self.assertEqual(deal["lifetime_velocity"], 12.0)
        self.assertEqual(deal["velocity_label"], "warming")

    def test_unsafe_vote_delta_is_null_without_losing_valid_vote_observations(self):
        scraped_at = "2026-06-22T13:00:00Z"
        for previous, current in ((-9007199254740991, 10), (9007199254740991, -10)):
            with self.subTest(previous=previous, current=current):
                snapshots = [
                    _snapshot("2026-06-22T12:00:00Z", **{"1": previous}),
                    _snapshot(scraped_at, **{"1": current}),
                ]
                deal = enrich_deals_with_velocity([_deal("1", current)], scraped_at, snapshots)[0]
                self.assertIsNone(deal["vote_delta"])
                self.assertEqual(deal["votes"], current)
                self.assertEqual(deal["momentum_story"]["sparkline_votes"][-1], current)
                self.assertIn(previous, deal["momentum_story"]["sparkline_votes"])
                self.assertEqual(deal["recent_velocity"] > 0, current > previous)
                self.assertEqual(deal["lifetime_velocity"], deal["recent_velocity"])

    def test_safe_vote_delta_boundaries_are_preserved(self):
        scraped_at = "2026-06-22T13:00:00Z"
        for current in (-9007199254740991, 9007199254740991):
            with self.subTest(current=current):
                snapshots = [
                    _snapshot("2026-06-22T12:00:00Z", **{"1": 0}),
                    _snapshot(scraped_at, **{"1": current}),
                ]
                deal = enrich_deals_with_velocity([_deal("1", current)], scraped_at, snapshots)[0]
                self.assertEqual(deal["vote_delta"], current)

    def test_new_deal_mid_window_has_no_false_zero_velocity(self):
        scraped_at = "2026-06-22T13:00:00Z"
        snapshots = [
            _snapshot("2026-06-22T12:00:00Z", **{"1": 10}),
            _snapshot(scraped_at, **{"1": 16, "2": 5}),
        ]
        enriched = enrich_deals_with_velocity(
            [_deal("1", 16), _deal("2", 5)], scraped_at, snapshots
        )
        deal_2 = next(deal for deal in enriched if deal["thread_id"] == "2")
        self.assertIsNone(deal_2["recent_velocity"])
        self.assertIsNone(deal_2["lifetime_velocity"])
        self.assertIsNone(deal_2["velocity_label"])

    def test_reappearing_deal_uses_last_actual_observation(self):
        scraped_at = "2026-06-22T12:30:00Z"
        snapshots = [
            _snapshot("2026-06-22T12:00:00Z", **{"1": 10}),
            _snapshot("2026-06-22T12:10:00Z", **{"2": 4}),
            _snapshot(scraped_at, **{"1": 16}),
        ]
        deal = enrich_deals_with_velocity([_deal("1", 16)], scraped_at, snapshots)[0]
        self.assertEqual(deal["vote_delta"], 6)
        self.assertEqual(deal["recent_velocity"], 12.0)
        self.assertEqual(deal["lifetime_velocity"], 12.0)

    def test_recent_and_lifetime_use_different_observation_points(self):
        scraped_at = "2026-06-22T14:00:00Z"
        snapshots = [
            _snapshot("2026-06-22T12:00:00Z", **{"1": 10}),
            _snapshot("2026-06-22T13:30:00Z", **{"1": 20}),
            _snapshot(scraped_at, **{"1": 30}),
        ]
        deal = enrich_deals_with_velocity([_deal("1", 30)], scraped_at, snapshots)[0]
        self.assertEqual(deal["recent_velocity"], 20.0)
        self.assertEqual(deal["lifetime_velocity"], 10.0)
        self.assertEqual(deal["velocity_label"], "hot")

    def test_discount_percentage_calculated(self):
        scraped_at = "2026-06-22T12:00:00Z"
        deal = enrich_deals_with_velocity(
            [_deal("1", 10, price="$25.00", original_price="$50.00")],
            scraped_at,
            [_snapshot(scraped_at, **{"1": 10})],
        )[0]
        self.assertEqual(deal["discount_percentage"], 50.0)

    def test_percentage_offers_preserve_text_without_calculating_discount(self):
        scraped_at = "2026-06-22T12:00:00Z"
        for price, expected in (
            ("20% off", None), ("Extra 10% Off", None), ("20% off w/ $35 purchase", None),
            ("$10 with 20% coupon", 80), ("2 for $0.40", 99.2),
            ("from $20", 60), ("10", 80), ("$0", 100), ("Free w/ $35 purchase", None),
            ("Save $10", None), ("$10 off", None), ("Buy 2 Get 1 Free", None),
        ):
            with self.subTest(price=price):
                deal = enrich_deals_with_velocity(
                    [_deal("1", 10, price=price, original_price="$50")],
                    scraped_at, [_snapshot(scraped_at, **{"1": 10})],
                )[0]
                self.assertEqual(deal["discount_percentage"], expected)
                self.assertEqual(deal["price"], price)
                self.assertEqual(deal["votes"], 10)

    def test_multi_buy_discount_uses_offer_amount(self):
        scraped_at = "2026-06-22T12:00:00Z"
        deal = enrich_deals_with_velocity(
            [_deal("1", 10, price="2 for $0.40", original_price="$13")],
            scraped_at,
            [_snapshot(scraped_at, **{"1": 10})],
        )[0]
        self.assertEqual(deal["discount_percentage"], 96.9)

    def test_nonfinite_amounts_and_discount_overflow_produce_no_discount(self):
        scraped_at = "2026-06-22T12:00:00Z"
        for label, price, original_price in (
            ("nonfinite price", "$" + "9" * 309, "$20"),
            ("nonfinite original", "$10", "$" + "9" * 309),
            ("finite amount overflows discount", "$1" + "0" * 308, "$1"),
        ):
            with self.subTest(label=label):
                deal = enrich_deals_with_velocity(
                    [_deal("1", 10, price=price, original_price=original_price)],
                    scraped_at,
                    [_snapshot(scraped_at, **{"1": 10})],
                )[0]
                self.assertIsNone(deal["discount_percentage"])

    def test_sorted_by_recent_velocity_descending(self):
        scraped_at = "2026-06-22T13:00:00Z"
        snapshots = [
            _snapshot("2026-06-22T12:00:00Z", **{"1": 10, "2": 10}),
            _snapshot(scraped_at, **{"1": 12, "2": 40}),
        ]
        enriched = enrich_deals_with_velocity(
            [_deal("1", 12), _deal("2", 40)], scraped_at, snapshots
        )
        self.assertEqual([deal["thread_id"] for deal in enriched], ["2", "1"])

    def test_momentum_story_uses_actual_observations_without_carrying_absence(self):
        scraped_at = "2026-06-22T12:00:00Z"
        snapshots = [
            _snapshot("2026-06-22T04:15:00Z", **{"1": 8}),
            _snapshot("2026-06-22T04:45:00Z", **{"2": 4}),
            _snapshot("2026-06-22T05:15:00Z", **{"1": 11}),
            _snapshot(scraped_at, **{"1": 13}),
        ]
        deal = enrich_deals_with_velocity([_deal("1", 13)], scraped_at, snapshots)[0]
        self.assertEqual(
            deal["momentum_story"],
            {
                "sparkline_votes": [
                    8,
                    None,
                    11,
                    None,
                    None,
                    None,
                    None,
                    None,
                    None,
                    None,
                    None,
                    None,
                    None,
                    None,
                    None,
                    13,
                ]
            },
        )

    def test_momentum_story_rejects_a_current_vote_mismatch(self):
        scraped_at = "2026-06-22T12:00:00Z"
        with self.assertRaisesRegex(ValueError, "current observation"):
            enrich_deals_with_velocity(
                [_deal("1", 11)],
                scraped_at,
                [_snapshot(scraped_at, **{"1": 10})],
            )


class TestComputeVelocityAndLabels(unittest.TestCase):
    def test_public_datetime_velocity_preserves_naive_aware_and_minute_floor_behavior(self):
        for suffix in ("", "+01:00"):
            with self.subTest(suffix=suffix):
                previous = datetime.fromisoformat("2026-10-05T12:00:00.999999" + suffix)
                current = datetime.fromisoformat("2026-10-05T13:00:00" + suffix)
                self.assertEqual(compute_velocity(36_000_000_000, current, 0, previous), 36010002768.54)
                self.assertEqual(compute_velocity(2, previous, 1, current), 60.0)

    def test_compute_velocity_handles_missing_previous(self):
        self.assertIsNone(compute_velocity(10, datetime(2026, 1, 1, 12), None, None))

    def test_velocity_label_thresholds(self):
        tiers = [
            (12, "warming", None),
            (18, "hot", "warming"),
            (24, "surging", "hot"),
            (30, "blazing", "surging"),
            (36, "on fire", "blazing"),
            (42, "inferno", "on fire"),
        ]
        for threshold, label, previous_label in tiers:
            with self.subTest(threshold=threshold):
                self.assertEqual(_velocity_label(threshold - 1, None), previous_label)
                self.assertEqual(_velocity_label(threshold - 0.01, None), previous_label)
                self.assertEqual(_velocity_label(threshold, None), label)
                self.assertEqual(_velocity_label(threshold + 0.01, None), label)
                self.assertEqual(_velocity_label(None, threshold), label)
        self.assertIsNone(_velocity_label(0.5, None))
        self.assertIsNone(_velocity_label(0, None))
        self.assertIsNone(_velocity_label(-1, None))
        self.assertIsNone(_velocity_label(None, None))

    def test_recent_velocity_takes_precedence_over_lifetime_for_heat(self):
        self.assertEqual(_velocity_label(12, 42), "warming")
        self.assertIsNone(_velocity_label(0, 42))

    def test_irregular_scrape_interval_uses_hourly_velocity(self):
        scraped_at = "2026-06-22T12:15:00Z"
        snapshots = [
            _snapshot("2026-06-22T12:00:00Z", **{"1": 10}),
            _snapshot(scraped_at, **{"1": 13}),
        ]
        deal = enrich_deals_with_velocity([_deal("1", 13)], scraped_at, snapshots)[0]
        self.assertEqual(deal["vote_delta"], 3)
        self.assertEqual(deal["recent_velocity"], 12.0)
        self.assertEqual(deal["velocity_label"], "warming")


if __name__ == "__main__":
    unittest.main()
