"""Unit tests for scraper.scraper.parse_deals against fixture HTML."""

import json
import shutil
import subprocess
import sys
import unittest
from dataclasses import asdict
from datetime import datetime, timezone
from pathlib import Path

from bs4 import BeautifulSoup

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from scraper.scraper import _card_text, _parse_price_to_float, parse_deals
from scraper.velocity import enrich_deals_with_velocity

FIXTURE = (Path(__file__).parent / "fixtures" / "frontpage_sample.html").read_text()
GRID_V2_FIXTURE = (Path(__file__).parent / "fixtures" / "frontpage_grid_v2_sample.html").read_text()
SCRAPED_AT = datetime(2026, 6, 22, 16, 0, 0, tzinfo=timezone.utc)
# Native Edge rejects these Unicode labels even though Node's URL/Edge validator
# accepts them. Source links must pass both runtimes; valid ACE forms stay intact.
NODE_ONLY_UNICODE_HOSTS = (
    "\u0870\u0871a\u0870", "\ua641\u0870\u0871",
    "a\u0661", "ab\u0661", "a1\u0661", "a\uff11\u0661", "a\u2460\u0661", "\u212a\u0661",
    "a\u0661\u0301", "a\u0661\u034f", "a\u0661\ufe0f", "a\u0661\u180f", "a\u0661\U000e0100",
    "\U0001f600\u0661", "\u0661-\u0662", "\u0661\U0001f600\u0662", "\u0661\u0301",
    "\u0661\u034f", "\u0661\ufe0f", "\u0661\u180b", "\u0661\U000e0100", "\u0661\U000e01ef", "\u0661\u180f",
)
INTERNATIONAL_HOST_ADMISSION = (
    ("\u0645\u062b\u0627\u0644\ua641\u0645", False),
    ("\u05e9\u05dc\u05d5\u05dd\ua641\u05e9", False),
    ("\u0627\ua641\u0627", False),
    ("xn--mgbh0fbd9486v", False),
    ("xn--9dbne9bd1047v", False),
    ("xn--mgba1704j", False),
    # Newer RTL codepoints lack legacy bidi classification. Shared-admitted
    # ACE forms remain valid even when their Unicode spelling fails Chromium.
    ("xn--a-eldbc", True),
    ("xn--a-fldd", True),
    ("xn--cxbac4172n", True),
    ("xn--cxbc2132j", True),
    ("\u0627\u06281\u0662\u0628", False),
    ("\u05d01\u0661\u05d0", False),
    ("\u0627\u0628\uff11\u0662\u0628", False),
    ("\u0627\u0628\u2460\u0662\u0628", False),
    ("\ufe8d\ufe8f1\u0662\ufe8f", False),
    ("xn--1-ymcdb30a", False),
    ("xn--1-zhcb39c", False),
    ("\u0662a", False),
    ("1\u0661", False),
    ("\u06611", False),
    ("\u0662-", False),
    ("\U0001f600\u0661\U0001f600", False),
    ("a\u0661-", False),
    ("a\u0661a", False),
    ("a\u06611", False),
    ("a\u0661\u0661", False),
    ("a\u0661\u05d0", False),
    ("a\u0661\u0628", False),
    ("a\u0661\u0301a", False),
    ("a\u0661\uff11", False),
    ("a\u0661\u2460", False),
    ("a\u0661\u212a", False),
    ("xn--aa-byd", False),
    ("xn--a1-byd", False),
    ("xn--a-bqca", False),
    ("exa\u2024mple", False),
    ("exa\u2025mple", False),
    ("exa\u2026mple", False),
    ("exa\ufe52mple", False),
    ("exa\ufe12mple", False),
    ("xn--example-s56c", False),
    ("xn--example-u673b", False),
    ("xn--a-bqc5012q", False),
    ("xn--a-bqc051u", False),
    ("xn--1-og0igab", False),
    ("xn--62g", False),
    ("xn--lm6c", False),
    ("xn--tua58m", False),
    ("xn--kkg", False),
    ("xn--7wa", False),
    ("xn--bfa", False),
    ("xn--dca", False),
    ("xn--g0a", False),
    ("xn--9hb6297j", False),
    ("xn--9hb851g", False),
    ("xn--v86cm194b", False),
    ("xn--9hb86334p", False),
    ("xn--9hb64834p", False),
    ("xn--9hb661g", False),
    ("\u0627\u06281\u0628", True),
    ("\u0627\u0628\u0662\u0628", True),
    ("\u05d01\u06f1\u05d0", True),
    ("xn--1-ymcdb", True),
    ("xn--mgbca5u", True),
    ("xn--a-bqc", True),
    ("xn--ab-cyd", True),
    ("xn--a1-cyd", True),
    ("xn--a-xbb50x", True),
    ("xn----9pce", True),
    ("\ufe8d\ufe8f1\ufe8f", True),
    ("xn--zca", True),
    ("\U0001f600\ufe0f", True),
    ("xn--9hb", True),
    ("xn--e28h", True),
    ("\u1e9e", True),
    ("\u00df", True),
    ("\u03c2", True),
    ("\u03c3", True),
    ("\u03a3", True),
    ("xn--3xa", True),
    ("xn--4xa", True),
    ("\u0130", True),
    ("i\u0307", True),
    ("xn--i-9bb", True),
    ("\u00c9", True),
    ("\u00e9", True),
    ("xn--9ca", True),
    ("\u0414", True),
    ("\u0434", True),
    ("xn--d1a", True),
    ("exa.mple", True),
    ("exa\u3002mple", True),
    ("exa\uff0emple", True),
    ("exa\uff61mple", True),
) + tuple((hostname, False) for hostname in NODE_ONLY_UNICODE_HOSTS)


class TestParseGridV2Deals(unittest.TestCase):
    def test_current_frontpage_cards_preserve_normalized_observation(self):
        deals = parse_deals(GRID_V2_FIXTURE, scraped_at=SCRAPED_AT)
        self.assertEqual([deal.thread_id for deal in deals], ["20147955", "20147433"])
        first, second = deals
        self.assertEqual(first.title, 'Costco Members: 70" Samsung U8000H Crystal UHD 4K Tizen Smart TV + 3-Yr Warranty')
        self.assertEqual(first.url, "https://slickdeals.net/f/20147955-70-samsung-u8000h-crystal-uhd-4k-tizen-smart-tv-2026-un70u8000hdxza-369-99-costco?src=frontpage")
        self.assertEqual((first.store, first.price, first.original_price), ("Costco Wholesale", "$370", "$500"))
        self.assertEqual((first.votes, first.comments, first.views), (15, 4, 0))
        self.assertEqual(first.posted_label, "Today 2:28 AM")
        self.assertEqual(first.posted_time, datetime(2026, 6, 22, 2, 28))
        self.assertEqual(first.posted_time_source, "card")
        self.assertEqual(first.found_by, "suicideskull")
        self.assertTrue(first.is_new)
        self.assertEqual(first.image_url, "https://static.slickdealscdn.com/attachment/9/4/6/5/6/8/450x450/21933897.thumb")
        self.assertEqual(first.scraped_at, SCRAPED_AT)
        self.assertEqual(second.title, "24-Ct Pure Organic Layered Fruit Bars (Strawberry Banana & Pineapple)")
        self.assertEqual((second.store, second.votes, second.comments, second.found_by), ("Amazon", 12, 2, "phoinix"))

    def test_mixed_card_versions_keep_first_complete_record_in_source_order(self):
        legacy_duplicate = '<div class="dealCard" data-threadid="20147955"><a class="dealCard__title" href="/f/20147955">Duplicate</a></div>'
        grid_cards = BeautifulSoup(GRID_V2_FIXTURE, "lxml").body.decode_contents()
        legacy_cards = BeautifulSoup(FIXTURE, "lxml").body.decode_contents()
        for first_html, later_html in ((grid_cards, legacy_duplicate), (legacy_duplicate, grid_cards)):
            with self.subTest(legacy_first=first_html == legacy_duplicate):
                first = parse_deals(first_html, scraped_at=SCRAPED_AT)[0]
                deals = parse_deals(first_html + later_html + legacy_cards, scraped_at=SCRAPED_AT)
                self.assertEqual([deal.thread_id for deal in deals], ["20147955", "20147433", "1001", "1002", "1003"])
                self.assertEqual(deals[0], first)

    def test_grid_cards_reuse_source_count_and_id_guards(self):
        html = (
            '<div class="dealCardGridV2" data-threadid="negative"><span class="dealCardVoting__dealScoreText">-4</span>'
            '<span class="dealCardComments__count">-2</span></div>'
            '<div class="dealCardGridV2" data-threadid="unsafe"><span class="dealCardVoting__dealScoreText">9007199254740992</span></div>'
            f'<div class="dealCardGridV2" data-threadid="{"x" * 129}"></div>'
            '<div class="dealCardGridV2"><a class="dealCardGridV2__title">Missing ID</a></div>'
        )
        deals = parse_deals(html + GRID_V2_FIXTURE, scraped_at=SCRAPED_AT)
        self.assertEqual([(deal.thread_id, deal.votes, deal.comments) for deal in deals], [
            ("negative", -4, 0), ("20147955", 15, 4), ("20147433", 12, 2),
        ])

    def test_grid_cards_reuse_inline_text_and_invalid_tooltip_fallback(self):
        html = '''<div class="dealCardGridV2" data-threadid="1">
          <a class="dealCardGridV2__title" href="javascript:alert(1)">Premium <span>USB</span> Cable with Wi<span>Fi</span></a>
          <span class="dealCardGridV2__store">Best <b>Buy</b></span>
          <span class="dealCardGridV2__finalPrice">Free <span>w/</span> $35+ purchase</span>
          <span class="dealCardUserInfo__timestamp" title="unknown date">30m ago</span>
          <div class="dealCardUserInfo__text"> Found by <span>dealhunter</span></div>
        </div>'''
        deals = parse_deals(html, scraped_at=SCRAPED_AT)
        self.assertEqual(len(deals), 1)
        deal = deals[0]
        self.assertEqual(deal.title, "Premium USB Cable with WiFi")
        self.assertEqual((deal.url, deal.store, deal.price), ("https://slickdeals.net/", "Best Buy", "Free w/ $35+ purchase"))
        self.assertEqual(deal.posted_time, datetime(2026, 6, 22, 15, 30))
        self.assertEqual(deal.found_by, "dealhunter")
        self.assertEqual((deal.original_price, deal.image_url), (None, None))
        self.assertFalse(deal.is_new)


class TestParseDeals(unittest.TestCase):
    def setUp(self):
        self.deals = parse_deals(FIXTURE, scraped_at=SCRAPED_AT)

    def test_parses_expected_number_of_cards(self):
        # 3 valid cards; the 4th card has no data-threadid and must be skipped.
        self.assertEqual(len(self.deals), 3)

    def test_cards_without_threadid_are_skipped(self):
        self.assertTrue(all(d.thread_id for d in self.deals))
        self.assertNotIn("No Thread ID", [d.title for d in self.deals])

    def test_oversized_source_thread_ids_preserve_valid_neighbors_and_deduplication(self):
        for label, thread_id in (("ASCII", "x" * 129), ("astral", "\U0001f6d2" * 129)):
            with self.subTest(label=label):
                html = (
                    '<div class="dealCard" data-threadid="1">'
                    '<span class="dealCardSocialControls__voteCount">-4</span></div>'
                    f'<div class="dealCard" data-threadid="{thread_id}"></div>'
                    '<div class="dealCard" data-threadid="2">'
                    '<span class="dealCardSocialControls__voteCount">3</span></div>'
                    '<div class="dealCard" data-threadid="1">'
                    '<span class="dealCardSocialControls__voteCount">99</span></div>'
                )
                deals = parse_deals(html, scraped_at=SCRAPED_AT)
                self.assertEqual([(deal.thread_id, deal.votes) for deal in deals], [("1", -4), ("2", 3)])

    def test_source_thread_id_limit_counts_unicode_characters(self):
        thread_ids = ["x" * 128, "\U0001f6d2" * 128]
        html = "".join(f'<div class="dealCard" data-threadid="{thread_id}"></div>' for thread_id in thread_ids)
        self.assertEqual([deal.thread_id for deal in parse_deals(html, scraped_at=SCRAPED_AT)], thread_ids)

    def test_unsafe_vote_cards_are_skipped_without_losing_valid_neighbors(self):
        for value in ("9007199254740992", "-9007199254740992", "9" * 4301):
            with self.subTest(digits=len(value)):
                html = (
                    '<div class="dealCard" data-threadid="before">'
                    '<span class="dealCardSocialControls__voteCount">-4</span></div>'
                    '<div class="dealCard" data-threadid="bad">'
                    f'<span class="dealCardSocialControls__voteCount">{value}</span></div>'
                    '<div class="dealCard" data-threadid="after">'
                    '<span class="dealCardSocialControls__voteCount">3</span></div>'
                    '<div class="dealCard" data-threadid="before">'
                    '<span class="dealCardSocialControls__voteCount">99</span></div>'
                )
                deals = parse_deals(html, scraped_at=SCRAPED_AT)
                self.assertEqual([(deal.thread_id, deal.votes) for deal in deals], [("before", -4), ("after", 3)])

    def test_invalid_comments_and_views_use_zero_default(self):
        for value in ("-3", "\u22123", "9007199254740992", "9" * 4301, "unavailable"):
            with self.subTest(digits=len(value)):
                html = (
                    f'<div class="dealCard" data-threadid="1" viewscount="{value}">'
                    '<span class="dealCardSocialControls__voteCount">-4</span>'
                    f'<span class="dealCardSocialControls__commentsCount">{value}</span></div>'
                )
                deal = parse_deals(html, scraped_at=SCRAPED_AT)[0]
                self.assertEqual((deal.votes, deal.comments, deal.views), (-4, 0, 0))

    def test_safe_integer_boundaries_and_missing_vote_defaults_are_preserved(self):
        html = """<div class="dealCard" data-threadid="positive" viewscount="9007199254740991">
          <span class="dealCardSocialControls__voteCount">9,007,199,254,740,991</span>
          <span class="dealCardSocialControls__commentsCount">9007199254740991</span>
        </div><div class="dealCard" data-threadid="negative">
          <span class="dealCardSocialControls__voteCount">\u22129007199254740991</span>
        </div><div class="dealCard" data-threadid="missing"></div>
        <div class="dealCard" data-threadid="unavailable">
          <span class="dealCardSocialControls__voteCount">unavailable</span>
        </div>"""
        deals = parse_deals(html, scraped_at=SCRAPED_AT)
        self.assertEqual([deal.votes for deal in deals], [9007199254740991, -9007199254740991, 0, 0])
        self.assertEqual((deals[0].comments, deals[0].views), (9007199254740991, 9007199254740991))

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

    def test_invalid_date_tooltips_preserve_visible_age_and_neighboring_cards(self):
        for tooltip in ("999999999999 days ago", "999999999999h ago", "999999999999m ago",
                        "Today 13:30 AM", "Yesterday 00:30 PM"):
            with self.subTest(tooltip=tooltip):
                html = (
                    '<div class="dealCard" data-threadid="1">'
                    f'<span class="dealCard__timestamp" title="{tooltip}">30m ago</span></div>'
                    '<div class="dealCard" data-threadid="2">'
                    '<span class="dealCard__timestamp">1h ago</span></div>'
                )
                first, second = parse_deals(html, scraped_at=SCRAPED_AT)
                self.assertEqual(first.posted_time, datetime(2026, 6, 22, 15, 30))
                self.assertEqual(second.thread_id, "2")
                self.assertEqual(second.posted_time, datetime(2026, 6, 22, 15, 0))

    def test_invalid_visible_age_uses_existing_scrape_time_fallback(self):
        html = """<div class="dealCard" data-threadid="1">
          <span class="dealCard__timestamp">999999999999h ago</span>
        </div>"""
        deal = parse_deals(html, scraped_at=SCRAPED_AT)[0]
        self.assertEqual(deal.posted_time, SCRAPED_AT.replace(tzinfo=None))

    def test_malformed_relative_tooltip_uses_valid_visible_age(self):
        for tooltip in ("-25h ago", "\u221225h ago", "+25h ago", "-1.25h ago",
                        "2h -30m ago", "2 days ago junk", "25h ag"):
            with self.subTest(tooltip=tooltip):
                html = (
                    '<div class="dealCard" data-threadid="1">'
                    f'<span class="dealCard__timestamp" title="{tooltip}">30m ago</span></div>'
                )
                deal = parse_deals(html, scraped_at=SCRAPED_AT)[0]
                self.assertEqual(deal.posted_time, datetime(2026, 6, 22, 15, 30))

    def test_malformed_relative_tooltip_and_visible_age_use_scrape_time(self):
        for tooltip, visible in (("-25h ago", "\u221225h ago"), ("-1.25h ago", "25.5h ago"),
                                 ("2 days ago junk", "2h -30m ago"), ("25h ag", "25h")):
            with self.subTest(tooltip=tooltip, visible=visible):
                html = (
                    '<div class="dealCard" data-threadid="1">'
                    f'<span class="dealCard__timestamp" title="{tooltip}">{visible}</span></div>'
                    '<div class="dealCard" data-threadid="2">'
                    '<span class="dealCard__timestamp">2h30m ago</span></div>'
                )
                first, neighbor = parse_deals(html, scraped_at=SCRAPED_AT)
                self.assertEqual(first.posted_time, SCRAPED_AT.replace(tzinfo=None))
                self.assertEqual(neighbor.posted_time, datetime(2026, 6, 22, 13, 30))

    @unittest.skipUnless(shutil.which("node"), "Node.js is required for the Edge/browser boundary check")
    def test_malformed_relative_ages_preserve_cards_in_the_default_published_window(self):
        rows = (
            ("bad-tooltip", "-25h ago", "30m ago", "2026-06-22T15:30:00Z", True),
            ("signed", None, "\u221225h ago", "2026-06-22T16:00:00Z", True),
            ("signed-minute", None, "+25m ago", "2026-06-22T16:00:00Z", True),
            ("signed-decimal", None, "-1.25h ago", "2026-06-22T16:00:00Z", True),
            ("decimal", None, "25.5h ago", "2026-06-22T16:00:00Z", True),
            ("mixed", "-2 days ago", "2h -30m ago", "2026-06-22T16:00:00Z", True),
            ("truncated", "25h ag", "25h", "2026-06-22T16:00:00Z", True),
            ("compound", None, "2h30m ago", "2026-06-22T13:30:00Z", True),
            ("old-day", None, "1 day ago", "2026-06-21T16:00:00Z", False),
            ("old-hour", None, "25h ago", "2026-06-21T15:00:00Z", False),
            ("absolute", None, "June 22, 2026 02:00 PM", "2026-06-22T14:00:00Z", True),
            ("today", None, "Today 12:00 PM", "2026-06-22T12:00:00Z", True),
            ("yesterday", None, "Yesterday 07:27 PM", "2026-06-21T19:27:00Z", False),
            ("recent", None, "Recently Posted", "2026-06-22T16:00:00Z", True),
            ("just", None, "Just Posted", "2026-06-22T16:00:00Z", True),
        )
        markup = []
        for thread_id, tooltip, visible, _expected_time, _included in rows:
            title = f' title="{tooltip}"' if tooltip else ""
            markup.append(
                f'<div class="dealCard" data-threadid="{thread_id}">'
                f'<a class="dealCard__title" href="/f/{thread_id}">Fixture {thread_id}</a>'
                f'<span class="dealCard__timestamp"{title}>{visible}</span></div>'
            )
        stamp = SCRAPED_AT.isoformat().replace("+00:00", "Z")
        deals = [asdict(deal) for deal in parse_deals("".join(markup), scraped_at=SCRAPED_AT)]
        for deal in deals:
            deal["posted_time"] = deal["posted_time"].isoformat() + "Z"
        observations = [{"scraped_at": stamp, "votes": {deal["thread_id"]: deal["votes"] for deal in deals}}]
        payload = {
            "parent_version": None,
            "snapshot": {"scraped_at": stamp, "count": len(deals),
                         "deals": enrich_deals_with_velocity(deals, stamp, observations)},
            "state": {"schema_version": 1, "snapshots": observations},
        }
        result = subprocess.run(
            [shutil.which("node"), "--input-type=module", "-e",
             "import { validatePublicationBody } from './supabase/functions/deal-data/logic.mjs';"
             "import app from './site/public/app.js';"
             "let input = ''; for await (const chunk of process.stdin) input += chunk;"
             "const body = JSON.parse(input); validatePublicationBody(body); const s = body.snapshot;"
             "const normalized = app.normalizeSnapshot(s, {scrapedAt:s.scraped_at, dealCount:s.count});"
             "console.log(JSON.stringify({posted:Object.fromEntries(s.deals.map(d=>[d.thread_id,d.posted_time])),"
             "visible:app.filterDealsByPostedWindow(normalized.deals, undefined, Date.parse(s.scraped_at)).map(d=>d.thread_id)}));"],
            input=json.dumps(payload), capture_output=True, text=True,
            cwd=Path(__file__).resolve().parent.parent, timeout=30, check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        display = json.loads(result.stdout)
        self.assertEqual(display["posted"], {thread_id: expected for thread_id, _, _, expected, _ in rows})
        self.assertEqual(set(display["visible"]), {thread_id for thread_id, _, _, _, included in rows if included})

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

    def test_leading_standalone_free_does_not_parse_qualification_as_a_price(self):
        for price in (
            "Free", "Free w/ $35+ purchase", "FREE w/ $35 purchase",
            " free after $10 rebate", "Free ($50 value)", "Free: minimum $35 purchase",
        ):
            with self.subTest(price=price):
                self.assertIsNone(_parse_price_to_float(price))
        for price, expected in (
            ("$0", 0), ("$10", 10), ("from $20", 20), ("2 for $0.40", 0.40),
            ("$10 + free shipping", 10), ("Freezer $35", 35),
        ):
            with self.subTest(price=price):
                self.assertEqual(_parse_price_to_float(price), expected)

    def test_percentage_offer_before_currency_does_not_parse_as_a_price(self):
        for price in (
            "20% off", "Extra 10% Off", "20% off w/ $35 purchase",
            " extra 20.5% OFF", "20 % off with $35 purchase", "Save 20%: $35 minimum",
        ):
            with self.subTest(price=price):
                self.assertIsNone(_parse_price_to_float(price))
        for price, expected in (
            ("$10 with 20% coupon", 10), ("$0 with 20% coupon", 0),
            ("2 for $0.40 with 20% coupon", 0.40), ("from $20 with 10% coupon", 20),
            ("10", 10), ("0", 0),
        ):
            with self.subTest(price=price):
                self.assertEqual(_parse_price_to_float(price), expected)

    def test_standalone_offer_text_is_not_a_purchase_amount(self):
        for price in (
            "Save $10", "$10 off", " SAVE $1,000.50 ", "\t$ 10.25\tOFF\n", "Save $0",
            "Buy 2 Get 1 Free", " BUY2 GET1 FREE ", "\tbuy 10\tget 3\tfree\n",
            "Save$10", "$10off", "Buy2Get1Free",
        ):
            with self.subTest(price=price):
                self.assertIsNone(_parse_price_to_float(price))
        for price, expected in (
            ("$25", 25), ("$10 with 20% coupon", 10), ("2 for $0.40", 0.40),
            ("from $20", 20), ("starting at $20", 20), ("$0", 0), ("10", 10), ("0", 0),
            ("$10 + free shipping", 10), ("Freezer $35", 35), ("Free w/ $35 purchase", None),
            ("20% off", None), ("Extra 10% Off", None), ("20% off w/ $35 purchase", None),
            ("$10 offer", 10), ("$10 official sale", 10), ("$10 after $5 rebate", 10),
            ("Save $10 w/ $35 purchase", 10), ("$10 off w/ $35 purchase", 10),
            ("Save $10, now $40", 10), ("$10 off, now $40", 10),
            ("Buy 2 Get 1 Free for $10", 10), ("Buy 2 Get 1 Free w/ $35 purchase", 35),
            ("Buy 2 Get 1 Free, now $40", 40),
            ("$10 OFF10 coupon", 10), ("Savings $10", 10), ("Buy2Get1Free, now $40", 40),
        ):
            with self.subTest(price=price):
                self.assertEqual(_parse_price_to_float(price), expected)

    @unittest.skipUnless(shutil.which("node"), "Node.js is required for the Edge/browser boundary check")
    def test_percentage_offer_discounts_do_not_affect_sorting_or_keep_tabs(self):
        cases = (
            ("1", "20% off", "$50"), ("2", "Extra 10% Off", "$50"),
            ("3", "20% off w/ $35 purchase", "$50"), ("4", "$25", "$50"),
            ("5", "$10 with 20% coupon", "$50"), ("6", "2 for $0.40", "$0.50"),
            ("7", "Free w/ $35+ purchase", "$50"), ("8", "10", "$50"),
            ("9", "from $20", "$50"), ("10", "$0 with 20% coupon", "$50"),
            ("11", "Save $10", "$50"), ("12", "$10 off", "$50"),
            ("13", "Buy 2 Get 1 Free", "$50"),
            ("14", "Save$10", "$50"), ("15", "$10off", "$50"), ("16", "Buy2Get1Free", "$50"),
        )
        inline_prices = {
            "14": "<span>Save</span><span>$10</span>",
            "15": "<span>$10</span><span>off</span>",
            "16": "<span>Buy</span><span>2</span><span>Get</span><span>1</span><span>Free</span>",
        }
        html = "".join(
            f'<div class="dealCard" data-threadid="{thread_id}">'
            f'<a class="dealCard__title" href="/f/{thread_id}">Offer neighbor {thread_id}</a>'
            f'<span class="dealCard__price">{inline_prices.get(thread_id, price)}</span>'
            f'<span class="dealCard__originalPrice">{original}</span>'
            '<span class="dealCardSocialControls__voteCount">100</span>'
            '<span class="dealCard__timestamp">Recently Posted</span></div>'
            for thread_id, price, original in cases
        )
        stamp = SCRAPED_AT.isoformat().replace("+00:00", "Z")
        deals = [asdict(deal) for deal in parse_deals(html, scraped_at=SCRAPED_AT)]
        for deal in deals:
            deal["posted_time"] = deal["posted_time"].isoformat() + "Z"
        observations = [
            {"scraped_at": "2026-06-22T15:50:00Z", "votes": {deal["thread_id"]: 0 for deal in deals}},
            {"scraped_at": stamp, "votes": {deal["thread_id"]: deal["votes"] for deal in deals}},
        ]
        payload = {
            "parent_version": None,
            "snapshot": {"scraped_at": stamp, "count": len(deals),
                         "deals": enrich_deals_with_velocity(deals, stamp, observations)},
            "state": {"schema_version": 1, "snapshots": observations},
        }
        result = subprocess.run(
            [shutil.which("node"), "--input-type=module", "-e",
             "import {validatePublicationBody} from './supabase/functions/deal-data/logic.mjs';"
             "import {remoteRuleMatchesDeal,matchingRadarRuleCount,validateRemoteRadarEnvelope} "
             "from './supabase/functions/notifications/logic.mjs';"
             "import app from './site/public/app.js';"
             "import radar from './site/public/features/deal-radar.js';"
             "let input=''; for await (const chunk of process.stdin) input+=chunk;"
             "const body=JSON.parse(input); validatePublicationBody(body);"
             "const s=app.normalizeSnapshot(body.snapshot,{scrapedAt:body.snapshot.scraped_at,dealCount:body.snapshot.count});"
             "const rule={id:'11111111-1111-4111-8111-111111111111',keywords:[],stores:[],excludeTerms:[],"
             "maxSimplePriceCents:null,minDiscountTenths:500,notifyAt:['inferno']};"
             "validateRemoteRadarEnvelope({version:1,rules:[rule]});"
             "console.log(JSON.stringify({sortedIds:app.sortDealsByDiscount(s.deals).map(d=>d.thread_id),"
             "rows:s.deals.map(d=>({price:d.price,discount:d.discount_percentage,heat:d.velocity_label,"
             "offerText:app.renderDealCard(d).includes(d.price),hasBadge:app.renderDealCard(d).includes('ticket-discount'),"
             "browserMatch:radar.matchesContent(rule,d),serverMatch:remoteRuleMatchesDeal(rule,d),"
             "browserNotification:radar.matchesNotification(rule,d),"
             "serverNotificationCount:matchingRadarRuleCount(d,{version:1,rules:[rule]})}))}));"],
            input=json.dumps(payload), capture_output=True, text=True,
            cwd=Path(__file__).resolve().parent.parent, timeout=30, check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        display = json.loads(result.stdout)
        self.assertEqual(display["sortedIds"], ["10", "5", "8", "9", "4", "6", "1", "2", "3", "7", "11", "12", "13", "14", "15", "16"])
        self.assertEqual([row["price"] for row in display["rows"]], [price for _, price, _ in cases])
        self.assertEqual([row["discount"] for row in display["rows"]],
                         [None, None, None, 50, 80, 20, None, 80, 60, 100, None, None, None, None, None, None])
        for index, row in enumerate(display["rows"]):
            with self.subTest(thread_id=cases[index][0]):
                matched = index in (3, 4, 7, 8, 9)
                self.assertEqual(row["browserMatch"], matched)
                self.assertEqual(row["serverMatch"], matched)
                self.assertEqual(row["browserNotification"], matched)
                self.assertEqual(row["serverNotificationCount"], int(matched))
                self.assertEqual(row["heat"], "inferno")
                self.assertTrue(row["offerText"])
                if index in (0, 1, 2, 6, 10, 11, 12, 13, 14, 15):
                    self.assertFalse(row["hasBadge"])
        self.assertEqual(payload["snapshot"]["count"], len(cases))
        self.assertEqual(payload["state"]["snapshots"][-1]["votes"],
                         {thread_id: 100 for thread_id, _, _ in cases})

    @unittest.skipUnless(shutil.which("node"), "Node.js is required for the Edge/browser boundary check")
    def test_free_qualification_card_has_no_false_discount_through_edge_and_browser(self):
        html = """<div class="dealCard" data-threadid="1">
          <a class="dealCard__title" href="/f/1">Premium <span>USB</span> Cable with Wi<span>Fi</span></a>
          <span class="dealCard__storeLink">Best <b>Buy</b></span>
          <span class="dealCard__price">Free <span>w/</span> $35+ purchase</span>
          <span class="dealCard__originalPrice">Was <b>$50</b></span>
          <span class="dealCard__timestamp">Today <b>12:00</b> PM</span>
        </div><div class="dealCard" data-threadid="2">
          <a class="dealCard__title" href="/f/2">Ordinary priced neighbor</a>
          <span class="dealCard__price">$40</span>
          <span class="dealCard__originalPrice">$50</span>
        </div>"""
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
             "import app from './site/public/app.js';"
             "let input = ''; for await (const chunk of process.stdin) input += chunk;"
             "const body = JSON.parse(input); validatePublicationBody(body);"
             "const free = body.snapshot.deals.find(deal => deal.thread_id === '1');"
             "const neighbor = body.snapshot.deals.find(deal => deal.thread_id === '2');"
             "const card = app.renderDealCard(free);"
             "console.log(JSON.stringify({discount: free.discount_percentage,"
             "formatted: app.formatDiscount(free.discount_percentage),"
             "neighborDiscount: neighbor.discount_percentage,"
             "neighborFormatted: app.formatDiscount(neighbor.discount_percentage),"
             "sortedIds: app.sortDealsByDiscount(body.snapshot.deals).map(deal => deal.thread_id),"
             "offerText: card.includes('Free w/ $35+ purchase'),"
             "condition: card.includes('Requires $35+ purchase'),"
             "hasDiscountBadge: card.includes('ticket-discount')}));"],
            input=json.dumps(payload), capture_output=True, text=True,
            cwd=Path(__file__).resolve().parent.parent, timeout=30, check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        display = json.loads(result.stdout)
        self.assertIsNone(display["discount"], result.stdout)
        self.assertEqual(display["formatted"], "")
        self.assertEqual(display["neighborDiscount"], 20)
        self.assertEqual(display["neighborFormatted"], "-20%")
        self.assertEqual(display["sortedIds"], ["2", "1"])
        self.assertTrue(display["offerText"])
        self.assertTrue(display["condition"])
        self.assertFalse(display["hasDiscountBadge"])
        self.assertEqual(payload["snapshot"]["count"], 2)
        self.assertEqual(payload["state"]["snapshots"][0]["votes"], {"1": 0, "2": 0})

    def test_explicit_line_breaks_preserve_card_words_and_noon_timestamp(self):
        html = """<div class="dealCard" data-threadid="1">
          <a class="dealCard__title" href="/f/1">Premium<br>USB Cable with Wi<span>Fi</span></a>
          <span class="dealCard__storeLink">Best<br/>Buy</span>
          <span class="dealCard__price">$<b>1</b>0<br>after rebate</span>
          <span class="dealCard__originalPrice">Was<br>$50</span>
          <span class="dealCard__timestamp">Today<br>12:00 PM</span>
        </div><div class="dealCard" data-threadid="2">
          <a class="dealCard__title" href="/f/2">Wi<span>Fi</span> neighbor</a>
          <span class="dealCard__price">$<b>1</b>0</span>
        </div>"""
        first, second = parse_deals(html, scraped_at=SCRAPED_AT)
        self.assertEqual((first.thread_id, second.thread_id), ("1", "2"))
        self.assertEqual(first.title, "Premium USB Cable with WiFi")
        self.assertEqual(first.url, "https://slickdeals.net/f/1")
        self.assertEqual(first.store, "Best Buy")
        self.assertEqual(first.price, "$10 after rebate")
        self.assertEqual(first.original_price, "Was $50")
        self.assertEqual(first.posted_label, "Today 12:00 PM")
        self.assertEqual(first.posted_time, datetime(2026, 6, 22, 12, 0, 0))
        self.assertEqual(second.title, "WiFi neighbor")
        self.assertEqual(second.price, "$10")

    def test_card_text_keeps_source_tree_and_ignored_nodes_unchanged(self):
        soup = BeautifulSoup(
            '<a href="/f/1">Premium<br>USB<!-- hidden comment -->'
            '<script>hidden script</script><style>hidden style</style> with Wi<span>Fi</span></a>',
            "lxml",
        )
        original = str(soup)
        for _read in range(2):
            self.assertEqual(_card_text(soup.a), "Premium USB with WiFi")
            self.assertEqual(str(soup), original)
            self.assertEqual(soup.a["href"], "/f/1")
            self.assertIsNotNone(soup.a.find("br"))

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

    def test_international_source_hostnames_preserve_browser_and_edge_admitted_forms(self):
        for hostname, admitted in INTERNATIONAL_HOST_ADMISSION:
            with self.subTest(hostname=hostname, admitted=admitted):
                href = f"https://{hostname}.example/deal"
                html = (
                    '<div class="dealCard" data-threadid="1">'
                    f'<a class="dealCard__title" href="{href}">Deal</a></div>'
                )
                deal = parse_deals(html, scraped_at=SCRAPED_AT)[0]
                self.assertEqual(deal.url, href if admitted else "https://slickdeals.net/")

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
        ) + tuple(f"https://{hostname}.example/deal" for hostname, _admitted in INTERNATIONAL_HOST_ADMISSION)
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
             "import app from './site/public/app.js';"
             "let input = ''; for await (const chunk of process.stdin) input += chunk;"
             "const { payload, admission } = JSON.parse(input); validatePublicationBody(payload);"
             "const s = payload.snapshot;"
             "const normalized = app.normalizeSnapshot(s, {scrapedAt:s.scraped_at, dealCount:s.count});"
             "if (normalized.count !== s.count || JSON.stringify(normalized.deals.map(d=>d.url)) !== "
             "JSON.stringify(s.deals.map(d=>d.url))) throw Error('Normalized cards or URLs changed');"
             "for (const { url, nodeAdmitted } of admission) {"
             "let nodeUrl = true; try { new URL(url); } catch { nodeUrl = false; }"
             "payload.snapshot.deals[0].url = url;"
             "let edge = true; try { validatePublicationBody(payload); } catch { edge = false; }"
             "if (nodeUrl !== edge || (nodeAdmitted !== null && edge !== nodeAdmitted)) "
             "throw Error('Hostname admission mismatch: ' + url); }"],
            input=json.dumps({"payload": payload, "admission": [
                # Node may tighten these labels; their browser-driven producer fallback remains fixed.
                {"url": f"https://{hostname}.example/deal", "nodeAdmitted": None if hostname in NODE_ONLY_UNICODE_HOSTS else admitted}
                for hostname, admitted in INTERNATIONAL_HOST_ADMISSION
            ]}), capture_output=True, text=True,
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
