"""Unit tests for scraper.scraper._parse_time_to_datetime and friends."""

import sys
import unittest
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from scraper.scraper import _parse_time_to_datetime, _parse_int, _parse_price_to_float


class TestParseTimeToDatetime(unittest.TestCase):
    def setUp(self):
        self.scraped_at = datetime(2026, 6, 22, 12, 0, 0, tzinfo=timezone.utc)

    def test_today_pm(self):
        result = _parse_time_to_datetime("Today 11:17 PM", self.scraped_at)
        self.assertEqual(result, datetime(2026, 6, 22, 23, 17, 0))

    def test_today_am(self):
        result = _parse_time_to_datetime("Today 08:32 AM", self.scraped_at)
        self.assertEqual(result, datetime(2026, 6, 22, 8, 32, 0))

    def test_absolute_date_pm(self):
        result = _parse_time_to_datetime("June 22, 2026 02:00 PM", self.scraped_at)
        self.assertEqual(result, datetime(2026, 6, 22, 14, 0, 0))

    def test_absolute_date_abbreviated_month(self):
        result = _parse_time_to_datetime("May 03, 2026 09:15 AM", self.scraped_at)
        self.assertEqual(result, datetime(2026, 5, 3, 9, 15, 0))

    def test_yesterday(self):
        result = _parse_time_to_datetime("Yesterday 07:27 PM", self.scraped_at)
        self.assertEqual(result, datetime(2026, 6, 21, 19, 27, 0))

    def test_hours_ago(self):
        result = _parse_time_to_datetime("2h ago", self.scraped_at)
        self.assertEqual(result, datetime(2026, 6, 22, 10, 0, 0))

    def test_compound_hours_and_minutes_ago(self):
        for label in ("2h 30m ago", "2h30m ago", "2H 30M AGO"):
            with self.subTest(label=label):
                self.assertEqual(
                    _parse_time_to_datetime(label, self.scraped_at),
                    datetime(2026, 6, 22, 9, 30, 0),
                )

    def test_compound_relative_time_crosses_midnight(self):
        self.assertEqual(
            _parse_time_to_datetime("13h 30m ago", self.scraped_at),
            datetime(2026, 6, 21, 22, 30, 0),
        )

    def test_minutes_ago(self):
        result = _parse_time_to_datetime("45m ago", self.scraped_at)
        self.assertEqual(result, datetime(2026, 6, 22, 11, 15, 0))

    def test_malformed_relative_ages_do_not_parse_unsigned_substrings(self):
        for label in (
            "-25h ago", "\u221225h ago", "+25h ago",
            "-2 days ago", "\u22122 days ago", "+2 days ago",
            "-25m ago", "\u221225m ago", "+25m ago",
            "-1.25h ago", "25.5h ago", "1.5 days ago", "-1.25m ago", "25.5m ago",
            "2h -30m ago", "2h \u221230m ago", "2h +30m ago", "2h 30.5m ago",
            "1 day 2h ago", "2 days ago 30m ago", "2h30m ago25m ago",
            "25h ago trailing", "junk 25h ago", "2 days ago junk",
            "25h", "25h ag", "2h30m", "2 days", "30m", "30m ag",
        ):
            with self.subTest(label=label):
                self.assertIsNone(_parse_time_to_datetime(label, self.scraped_at))

    def test_unsigned_relative_age_spacing_case_and_compound_minutes_remain_supported(self):
        for label, expected in (
            ("  2 h 30 m AGO \t", datetime(2026, 6, 22, 9, 30)),
            ("0002h0030m ago", datetime(2026, 6, 22, 9, 30)),
            ("2h90m ago", datetime(2026, 6, 22, 8, 30)),
            ("0h0m ago", datetime(2026, 6, 22, 12, 0)),
            (" 45 M AGO ", datetime(2026, 6, 22, 11, 15)),
            ("\t2 DAY AGO\n", datetime(2026, 6, 20, 12, 0)),
        ):
            with self.subTest(label=label):
                self.assertEqual(_parse_time_to_datetime(label, self.scraped_at), expected)

    def test_out_of_range_relative_ages_return_none(self):
        for suffix in (" days ago", "h ago", "m ago"):
            for digits in (12, 4301):
                with self.subTest(suffix=suffix, digits=digits):
                    self.assertIsNone(_parse_time_to_datetime("9" * digits + suffix, self.scraped_at))
        for digits in (12, 4301):
            for label in ("9" * digits + "h30m ago", "2h" + "9" * digits + "m ago"):
                with self.subTest(compound=True, digits=digits):
                    self.assertIsNone(_parse_time_to_datetime(label, self.scraped_at))

    def test_invalid_twelve_hour_times_return_none(self):
        for prefix in ("Today", "Yesterday", "June 22, 2026"):
            for clock in ("00:30 AM", "00:30 PM", "13:30 AM", "23:30 AM"):
                with self.subTest(prefix=prefix, clock=clock):
                    self.assertIsNone(_parse_time_to_datetime(f"{prefix} {clock}", self.scraped_at))

    def test_twelve_hour_boundaries_remain_valid(self):
        for label, expected in (
            ("Today 12:30 AM", datetime(2026, 6, 22, 0, 30)),
            ("Today 12:30 PM", datetime(2026, 6, 22, 12, 30)),
            ("Yesterday 12:30 AM", datetime(2026, 6, 21, 0, 30)),
            ("Yesterday 12:30 PM", datetime(2026, 6, 21, 12, 30)),
        ):
            with self.subTest(label=label):
                self.assertEqual(_parse_time_to_datetime(label, self.scraped_at), expected)

    def test_recently_posted_uses_reference_time(self):
        result = _parse_time_to_datetime("recently posted", self.scraped_at)
        self.assertEqual(result, datetime(2026, 6, 22, 12, 0, 0))

    def test_unparseable_returns_none(self):
        self.assertIsNone(_parse_time_to_datetime("", self.scraped_at))
        self.assertIsNone(_parse_time_to_datetime("gibberish", self.scraped_at))

    def test_utc_storage_format(self):
        result = _parse_time_to_datetime("Today 11:17 PM", self.scraped_at)
        self.assertIsNone(result.tzinfo)
        self.assertEqual(result.isoformat() + "Z", "2026-06-22T23:17:00Z")


class TestParseHelpers(unittest.TestCase):
    def test_parse_int_strips_non_digits(self):
        self.assertEqual(_parse_int("1,234 votes"), 1234)
        self.assertEqual(_parse_int(None), 0)
        self.assertEqual(_parse_int(""), 0)
        self.assertEqual(_parse_int("no digits here"), 0)

    def test_parse_int_preserves_signed_vote_counts(self):
        for value, expected in (("-5", -5), ("\u22125", -5), ("+5", 5), ("-1,234 votes", -1234)):
            with self.subTest(value=value):
                self.assertEqual(_parse_int(value), expected)

    def test_parse_int_rejects_unsafe_and_unconvertible_counts(self):
        for value in ("9007199254740992", "-9007199254740992", "9" * 4301):
            with self.subTest(digits=len(value)):
                self.assertIsNone(_parse_int(value))

    def test_parse_price_to_float(self):
        self.assertEqual(_parse_price_to_float("$149.99"), 149.99)
        self.assertEqual(_parse_price_to_float("$1,299"), 1299.0)
        self.assertEqual(_parse_price_to_float("from $20"), 20.0)
        self.assertIsNone(_parse_price_to_float(None))
        self.assertIsNone(_parse_price_to_float("Free"))

    def test_parse_multi_buy_price_uses_offer_amount(self):
        self.assertEqual(_parse_price_to_float("2 for $0.40"), 0.40)
        self.assertEqual(_parse_price_to_float("5 for $15"), 15.0)

    def test_nonfinite_price_amounts_return_none(self):
        for price in ("$" + "9" * 309, "9" * 309):
            with self.subTest(currency=price.startswith("$")):
                self.assertIsNone(_parse_price_to_float(price))


if __name__ == "__main__":
    unittest.main()
