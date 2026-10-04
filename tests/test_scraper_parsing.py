"""Unit tests for scraper.scraper.parse_deals against fixture HTML."""

import json
import shutil
import subprocess
import sys
import unittest
from dataclasses import asdict
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from scraper.scraper import parse_deals
from scraper.velocity import enrich_deals_with_velocity

FIXTURE = (Path(__file__).parent / "fixtures" / "frontpage_sample.html").read_text()
SCRAPED_AT = datetime(2026, 6, 22, 16, 0, 0, tzinfo=timezone.utc)


class TestParseDeals(unittest.TestCase):
    def setUp(self):
        self.deals = parse_deals(FIXTURE, scraped_at=SCRAPED_AT)

    def test_parses_expected_number_of_cards(self):
        # 3 valid cards; the 4th card has no data-threadid and must be skipped.
        self.assertEqual(len(self.deals), 3)

    def test_cards_without_threadid_are_skipped(self):
        self.assertTrue(all(d.thread_id for d in self.deals))
        self.assertNotIn("No Thread ID", [d.title for d in self.deals])

    def test_inline_card_text_preserves_word_boundaries_and_compounds(self):
        html = """<div class="dealCard" data-threadid="1">
          <a class="dealCard__title" href="/f/1">Premium <span>USB</span> Cable with Wi<span>Fi</span></a>
          <span class="dealCard__storeLink">Best <b>Buy</b></span>
        </div>"""
        deal = parse_deals(html, scraped_at=SCRAPED_AT)[0]
        self.assertEqual(deal.title, "Premium USB Cable with WiFi")
        self.assertEqual(deal.store, "Best Buy")

    def test_invalid_timestamp_tooltip_uses_valid_visible_age(self):
        html = """<div class="dealCard" data-threadid="1">
          <span class="dealCard__timestamp" title="unknown date">30m ago</span>
        </div>"""
        deal = parse_deals(html, scraped_at=SCRAPED_AT)[0]
        self.assertEqual(deal.posted_time, datetime(2026, 6, 22, 15, 30, 0))
        self.assertEqual(deal.posted_time_source, "card")

    def test_inline_offer_currency_and_timestamp_preserve_visible_text(self):
        html = """<div class="dealCard" data-threadid="1">
          <span class="dealCard__price">Free <span>w/</span> $35+ purchase</span>
          <span class="dealCard__originalPrice">Was <b>$50</b></span>
          <span class="dealCard__timestamp">Today <b>12:00</b> PM</span>
        </div><div class="dealCard" data-threadid="2">
          <span class="dealCard__price">$<b>1</b>0</span>
        </div>"""
        first, second = parse_deals(html, scraped_at=SCRAPED_AT)
        self.assertEqual(first.price, "Free w/ $35+ purchase")
        self.assertEqual(first.original_price, "Was $50")
        self.assertEqual(first.posted_label, "Today 12:00 PM")
        self.assertEqual(first.posted_time, datetime(2026, 6, 22, 12, 0, 0))
        self.assertEqual(second.price, "$10")

    def test_day_relative_card_age_does_not_look_newly_posted(self):
        for label, expected in (
            ("1 day ago", datetime(2026, 6, 21, 16, 0, 0)),
            ("2 days ago", datetime(2026, 6, 20, 16, 0, 0)),
        ):
            with self.subTest(label=label):
                html = (
                    '<div class="dealCard" data-threadid="1">'
                    f'<span class="dealCard__timestamp">{label}</span></div>'
                )
                self.assertEqual(parse_deals(html, scraped_at=SCRAPED_AT)[0].posted_time, expected)

    def test_unsafe_deal_urls_fall_back_to_source_homepage(self):
        for href in (
            "javascript:alert(1)",
            "data:text/html,test",
            "java&#10;script:alert(1)",
            "https://example.test/&#10;path",
            "https://example.test/raw space",
            "https://[invalid-host",
            "https://",
            "https://example.test:not-a-port/deal",
            "https://example.test:99999/deal",
            "https://%zz/deal",
            "https://invalid|host/deal",
            "https://[fe80::1%25eth0]/deal",
            "https://[v1.example]/deal",
            "https://999.999.999.999/deal",
            "https://example.123/deal",
            "https://xn--/deal",
            "https://\u0301.example/deal",
            "https://xn--lsa.example/deal",
            "https://shop\u3002\u0301.example/deal",
            "https://bad\u200dhost.example/deal",
        ):
            with self.subTest(href=href):
                html = (
                    '<div class="dealCard" data-threadid="1">'
                    f'<a class="dealCard__title" href="{href}">Deal</a></div>'
                )
                deal = parse_deals(html, scraped_at=SCRAPED_AT)[0]
                self.assertEqual(deal.url, "https://slickdeals.net/")

    def test_safe_deal_urls_remain_navigable(self):
        for href, expected in (
            ("/f/123-deal", "https://slickdeals.net/f/123-deal"),
            ("//slickdeals.net/f/123", "https://slickdeals.net/f/123"),
            ("https://example.test/deal", "https://example.test/deal"),
            ("http://example.test/deal", "http://example.test/deal"),
            ("https://example.test/encoded%20space", "https://example.test/encoded%20space"),
            ("https://example.test:8443/deal", "https://example.test:8443/deal"),
            ("https://b\u00fccher.example/deal", "https://b\u00fccher.example/deal"),
            ("https://fa\u00df.example/deal", "https://fa\u00df.example/deal"),
            ("https://xn--fa-hia.example/deal", "https://xn--fa-hia.example/deal"),
            ("http://127.0.0.1:8080/deal", "http://127.0.0.1:8080/deal"),
            ("https://[2001:db8::1]/deal", "https://[2001:db8::1]/deal"),
        ):
            with self.subTest(href=href):
                html = (
                    '<div class="dealCard" data-threadid="1">'
                    f'<a class="dealCard__title" href="{href}">Deal</a></div>'
                )
                self.assertEqual(parse_deals(html, scraped_at=SCRAPED_AT)[0].url, expected)

    @unittest.skipUnless(shutil.which("node"), "Node.js is required for the Edge boundary check")
    def test_normalized_source_urls_pass_actual_edge_publication_validation(self):
        hrefs = (
            "https://example.test:not-a-port/deal",
            "https://example.test:99999/deal",
            "https://%zz/deal",
            "https://[v1.example]/deal",
            "https://\u0301.example/deal",
            "https://xn--lsa.example/deal",
            "https://shop\u3002\u0301.example/deal",
            "https://b\u00fccher.example/deal",
            "https://fa\u00df.example/deal",
            "https://xn--fa-hia.example/deal",
            "http://127.0.0.1:8080/deal",
            "https://[2001:db8::1]/deal",
        )
        html = "".join(
            f'<div class="dealCard" data-threadid="{index}">'
            f'<a class="dealCard__title" href="{href}">Deal</a></div>'
            for index, href in enumerate(hrefs)
        )
        stamp = SCRAPED_AT.isoformat().replace("+00:00", "Z")
        deals = [asdict(deal) for deal in parse_deals(html, scraped_at=SCRAPED_AT)]
        for deal in deals:
            deal["posted_time"] = deal["posted_time"].isoformat() + "Z"
        observations = [{"scraped_at": stamp, "votes": {deal["thread_id"]: deal["votes"] for deal in deals}}]
        payload = {
            "parent_version": None,
            "snapshot": {
                "scraped_at": stamp, "count": len(deals),
                "deals": enrich_deals_with_velocity(deals, stamp, observations),
            },
            "state": {"schema_version": 1, "snapshots": observations},
        }
        result = subprocess.run(
            [shutil.which("node"), "--input-type=module", "-e",
             "import { validatePublicationBody } from './supabase/functions/deal-data/logic.mjs';"
             "let input = ''; for await (const chunk of process.stdin) input += chunk;"
             "validatePublicationBody(JSON.parse(input));"],
            input=json.dumps(payload), capture_output=True, text=True,
            cwd=Path(__file__).resolve().parent.parent, timeout=30, check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_repeated_cards_keep_first_record_and_source_order(self):
        repeated = FIXTURE.replace("Amazing Widget 50% Off", "Repeated Widget").replace(
            ">128<", ">999<"
        )
        for extra_html in (FIXTURE, repeated):
            with self.subTest(conflicting_fields=extra_html == repeated):
                html = FIXTURE.replace("</body>", extra_html + "</body>")
                self.assertEqual(parse_deals(html, scraped_at=SCRAPED_AT), self.deals)

    def test_fully_populated_card_fields(self):
        deal = next(d for d in self.deals if d.thread_id == "1001")
        self.assertEqual(deal.title, "Amazing Widget 50% Off")
        self.assertEqual(deal.url, "https://slickdeals.net/f/1001-widget-deal")
        self.assertEqual(deal.store, "Amazon")
        self.assertEqual(deal.price, "$24.99")
        self.assertEqual(deal.original_price, "$49.99")
        self.assertEqual(deal.votes, 128)
        self.assertEqual(deal.comments, 12)
        self.assertEqual(deal.views, 4532)  # comma stripped
        self.assertEqual(deal.found_by, "dealhunter22")
        self.assertFalse(deal.is_new)
        self.assertEqual(deal.image_url, "https://slickdeals.net/img/1001.jpg")

    def test_card_with_title_attribute_resolves_precise_date(self):
        """When the timestamp element carries a `title` attribute with an
        absolute date, the card date is used directly."""
        deal = next(d for d in self.deals if d.thread_id == "1001")
        self.assertEqual(deal.posted_time, datetime(2026, 6, 22, 14, 0, 0))
        self.assertEqual(deal.posted_time_source, "card")

    def test_card_with_only_relative_text_still_parses(self):
        deal = next(d for d in self.deals if d.thread_id == "1002")
        # "30m ago" relative to 16:00 UTC -> 15:30 UTC
        self.assertEqual(deal.posted_time, datetime(2026, 6, 22, 15, 30, 0))
        self.assertEqual(deal.posted_time_source, "card")
        self.assertTrue(deal.is_new)

    def test_card_with_recently_posted_label_uses_scrape_time(self):
        deal = next(d for d in self.deals if d.thread_id == "1003")
        self.assertEqual(deal.posted_time, datetime(2026, 6, 22, 16, 0, 0))
        self.assertEqual(deal.posted_time_source, "card")


if __name__ == "__main__":
    unittest.main()
