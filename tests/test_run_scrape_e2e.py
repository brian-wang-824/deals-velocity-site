"""End-to-end scraper orchestration tests with all network edges mocked."""

import http.client
import io
import json
import os
import shutil
import subprocess
import sys
import unittest
from contextlib import redirect_stdout
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import MagicMock, patch

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT))
sys.path.insert(0, str(REPO_ROOT / "scripts"))

import run_scrape
from scraper import scraper as scraper_module
from scraper.scraper import Deal, parse_deals


FIXED_NOW = datetime(2026, 7, 18, 13, 0, 0, tzinfo=timezone.utc)
PARENT_VERSION = "a" * 64


class _FixedDateTime(datetime):
    @classmethod
    def now(cls, tz=None):
        return FIXED_NOW if tz is not None else FIXED_NOW.replace(tzinfo=None)


class _Response:
    def __init__(self, status=200, body=b""):
        self.status = status
        self._body = body

    def read(self, amount=-1):
        return self._body if amount == -1 else self._body[:amount]

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False


def _native_http_response(raw):
    socket = MagicMock()
    socket.makefile.return_value = io.BytesIO(raw)
    return http.client.HTTPResponse(socket)


def _fake_deal(thread_id, votes):
    return Deal(
        thread_id=thread_id,
        title=f"Deal {thread_id}",
        url=f"https://slickdeals.net/f/{thread_id}",
        store="Amazon",
        price="$10.00",
        original_price="$20.00",
        votes=votes,
        comments=0,
        views=0,
        posted_label="July 18, 2026 12:00 PM",
        posted_time=datetime(2026, 7, 18, 12, 0, 0),
        posted_time_source="card",
        found_by=None,
        is_new=False,
        image_url="https://slickdeals.net/img/x.jpg",
        scraped_at=FIXED_NOW,
    )


def _publication(snapshot, published=True):
    return {
        "ok": True,
        "published": published,
        "version": "b" * 64,
        "snapshot_path": f"v1/2026/07/18/{'b' * 64}.json",
        "scraped_at": snapshot["scraped_at"],
    }


def _context(state=None, parent_version=PARENT_VERSION, state_version=PARENT_VERSION):
    return {
        "parent_version": parent_version,
        "state_version": state_version,
        "state": state or run_scrape._empty_state(),
    }


class TestRunScrapeEndToEnd(unittest.IsolatedAsyncioTestCase):
    @unittest.skipUnless(shutil.which("node"), "Node.js is required for the Edge boundary check")
    async def test_edge_nanosecond_history_survives_state_read_enrichment_and_republication(self):
        first = "2026-07-18T12:00:00.0000001Z"
        second = "2026-07-18T12:00:00.0000002Z"
        state = {"schema_version": 1, "snapshots": [
            {"scraped_at": first, "votes": {"1": 10}},
            {"scraped_at": second, "votes": {"1": 11}},
        ]}
        prior_deal = run_scrape.deal_to_json_dict(_fake_deal("1", 11))
        prior_deal.pop("scraped_at")
        prior_deal.update({"discount_percentage": 50.0, "recent_velocity": None,
                           "lifetime_velocity": None, "vote_delta": None, "velocity_label": None})
        initial = {"parent_version": None, "state": state, "snapshot": {
            "scraped_at": second, "count": 1, "deals": [prior_deal],
        }}
        admitted = subprocess.run(
            [shutil.which("node"), "--input-type=module", "-e",
             "import { validatePublicationBody, canonicalJson } from './supabase/functions/deal-data/logic.mjs';"
             "let input = ''; for await (const chunk of process.stdin) input += chunk;"
             "const publication = JSON.parse(input); validatePublicationBody(publication);"
             "console.log(canonicalJson({parent_version:'a'.repeat(64),state_version:'a'.repeat(64),state:publication.state}));"],
            input=json.dumps(initial), capture_output=True, text=True, cwd=REPO_ROOT, timeout=30, check=False,
        )
        self.assertEqual(admitted.returncode, 0, admitted.stderr)
        self.assertEqual(json.loads(admitted.stdout)["state"], state)
        captured = {}
        routes = []

        def service_http(request, timeout):
            routes.append(request.get_method())
            if request.get_method() == "GET":
                return _Response(body=admitted.stdout.encode("utf-8"))
            captured["wire"] = request.data
            captured["body"] = json.loads(request.data)
            return _Response(body=json.dumps(_publication(captured["body"]["snapshot"])).encode("utf-8"))

        with (
            patch.object(run_scrape, "datetime", _FixedDateTime),
            patch.object(run_scrape, "fetch_frontpage_deals", return_value=[_fake_deal("1", 15)]),
            patch.dict(os.environ, {
                "SUPABASE_DEAL_DATA_FUNCTION_URL": "https://project.test/functions/v1/deal-data",
                "DEAL_DATA_PUBLISH_SECRET": "fixture-secret",
            }, clear=True),
            patch.object(run_scrape.urllib.request, "urlopen", side_effect=service_http),
            patch.object(run_scrape, "dispatch_notifications", return_value=True) as notify,
        ):
            await run_scrape.run()

        self.assertEqual(routes, ["GET", "POST"])
        snapshot = captured["body"]["snapshot"]
        self.assertEqual(snapshot["scraped_at"], "2026-07-18T13:00:00Z", "producer timestamp generation is unchanged")
        self.assertEqual(captured["body"]["parent_version"], PARENT_VERSION)
        self.assertEqual(captured["body"]["state"]["snapshots"][:2], state["snapshots"])
        deal = snapshot["deals"][0]
        self.assertEqual(deal["vote_delta"], 4)
        self.assertEqual(deal["recent_velocity"], 4.0)
        self.assertEqual(deal["lifetime_velocity"], 5.0)
        self.assertEqual(deal["momentum_story"]["sparkline_votes"], [None] * 14 + [11, 15])
        notify.assert_called_once_with(snapshot)
        validated = subprocess.run(
            [shutil.which("node"), "--input-type=module", "-e",
             "import { validatePublicationBody } from './supabase/functions/deal-data/logic.mjs';"
             "let input = ''; for await (const chunk of process.stdin) input += chunk;"
             "validatePublicationBody(JSON.parse(input));"],
            input=captured["wire"], capture_output=True, cwd=REPO_ROOT, timeout=30, check=False,
        )
        self.assertEqual(validated.returncode, 0, validated.stderr.decode("utf-8"))

    @unittest.skipIf(scraper_module.httpx is None, "httpx not installed")
    @unittest.skipUnless(shutil.which("node"), "Node.js is required for the Edge boundary check")
    async def test_international_source_links_preserve_neighboring_cards_and_publication(self):
        for href in (
            "https://\u0627\u06281\u0662\u0628.example/deal",
            "https://\u0627\u0628\uff11\u0662\u0628.example/deal",
            "https://xn--1-ymcdb30a.example/deal",
            "https://exa\u2024mple.example/deal",
            "https://xn--example-u673b.example/deal",
            "https://xn--a-bqc5012q.example/deal",
            "https://ab\u0661.example/deal",  # Node admits this; the native browser rejects the snapshot.
            "https://\u0661-\u0662.example/deal",
            "https://a\u0661a.example/deal",
            "https://xn--aa-byd.example/deal",
        ):
            with self.subTest(href=href):
                html = (
                    '<div class="dealCard" data-threadid="1"><a class="dealCard__title" href="/f/1">First</a></div>'
                    f'<div class="dealCard" data-threadid="2"><a class="dealCard__title" href="{href}">Middle</a></div>'
                    '<div class="dealCard" data-threadid="3"><a class="dealCard__title" href="/f/3">Last</a></div>'
                )
                captured = {}

                def publish_http(request, timeout):
                    captured["wire"] = request.data
                    captured["body"] = json.loads(request.data)
                    return _Response(body=json.dumps(_publication(captured["body"]["snapshot"])).encode("utf-8"))

                async with scraper_module.httpx.AsyncClient(transport=scraper_module.httpx.MockTransport(
                    lambda _request: scraper_module.httpx.Response(200, content=html.encode("utf-8"))
                )) as client:
                    async def fetch():
                        return await scraper_module.fetch_frontpage_deals(client=client)

                    with (
                        patch.object(run_scrape, "datetime", _FixedDateTime),
                        patch.object(scraper_module, "datetime", _FixedDateTime),
                        patch.object(run_scrape, "fetch_publication_context", return_value=run_scrape._empty_publication_context()),
                        patch.object(run_scrape, "fetch_frontpage_deals", side_effect=fetch),
                        patch.dict(os.environ, {
                            "SUPABASE_DEAL_DATA_FUNCTION_URL": "https://project.test/functions/v1/deal-data",
                            "DEAL_DATA_PUBLISH_SECRET": "test-secret",
                        }, clear=True),
                        patch.object(run_scrape.urllib.request, "urlopen", side_effect=publish_http) as publish,
                        patch.object(run_scrape, "dispatch_notifications", return_value=True) as notify,
                    ):
                        await run_scrape.run()

                result = subprocess.run(
                    [shutil.which("node"), "--input-type=module", "-e",
                     "import { validatePublicationBody } from './supabase/functions/deal-data/logic.mjs';"
                     "let input = ''; for await (const chunk of process.stdin) input += chunk;"
                     "validatePublicationBody(JSON.parse(input));"],
                    input=captured["wire"], capture_output=True, cwd=REPO_ROOT, timeout=30, check=False,
                )
                self.assertEqual(result.returncode, 0, result.stderr.decode("utf-8"))
                self.assertEqual([deal["thread_id"] for deal in captured["body"]["snapshot"]["deals"]], ["1", "2", "3"])
                self.assertEqual([deal["url"] for deal in captured["body"]["snapshot"]["deals"]], [
                    "https://slickdeals.net/f/1", "https://slickdeals.net/", "https://slickdeals.net/f/3",
                ])
                self.assertEqual(captured["body"]["state"]["snapshots"][-1]["votes"], {"1": 0, "2": 0, "3": 0})
                publish.assert_called_once()
                notify.assert_called_once_with(captured["body"]["snapshot"])

    @unittest.skipIf(scraper_module.httpx is None, "httpx not installed")
    @unittest.skipUnless(shutil.which("node"), "Node.js is required for the Edge boundary check")
    async def test_retained_surrogate_ids_and_normal_unicode_preserve_publication_wire_contract(self):
        node = shutil.which("node")
        initial = {
            "schema_version": 1,
            "snapshots": [{"scraped_at": "2026-07-18T12:50:00Z", "votes": {
                "\ud800": 1, "\udfff": 2, "old-\U0001f6d2-é": 3, "literal-\\ud800": 4,
            }}],
        }
        context_result = subprocess.run(
            [node, "--input-type=module", "-e",
             "import { validateCompactState, canonicalJson } from './supabase/functions/deal-data/logic.mjs';"
             "let input = ''; for await (const chunk of process.stdin) input += chunk;"
             "const state = JSON.parse(input); validateCompactState(state);"
             "process.stdout.write(canonicalJson({ parent_version: 'a'.repeat(64), state_version: 'a'.repeat(64), state }));"],
            input=json.dumps(initial).encode("utf-8"), capture_output=True, cwd=REPO_ROOT,
            timeout=30, check=False,
        )
        self.assertEqual(context_result.returncode, 0, context_result.stderr.decode("utf-8"))
        # A global ASCII-escaping workaround would exceed the unchanged 3 MiB upload limit.
        title = "Café 中文 " + "\U0001f6d2" * 270000
        html = f'<div class="dealCard" data-threadid="cart-\U0001f6d2-é"><a class="dealCard__title" href="/f/1">{title}</a></div>'
        captured = {}

        def service_http(request, timeout):
            if request.get_method() == "GET":
                return _Response(body=context_result.stdout)
            captured["wire"] = request.data
            captured["body"] = json.loads(request.data)
            return _Response(body=json.dumps(_publication(captured["body"]["snapshot"])).encode("utf-8"))

        async with scraper_module.httpx.AsyncClient(transport=scraper_module.httpx.MockTransport(
            lambda _request: scraper_module.httpx.Response(200, content=html.encode("utf-8"))
        )) as client:
            async def fetch():
                return await scraper_module.fetch_frontpage_deals(client=client)

            with (
                patch.object(run_scrape, "datetime", _FixedDateTime),
                patch.object(scraper_module, "datetime", _FixedDateTime),
                patch.object(run_scrape, "fetch_frontpage_deals", side_effect=fetch),
                patch.dict(os.environ, {
                    "SUPABASE_DEAL_DATA_FUNCTION_URL": "https://project.test/functions/v1/deal-data",
                    "DEAL_DATA_PUBLISH_SECRET": "test-secret",
                }, clear=True),
                patch.object(run_scrape.urllib.request, "urlopen", side_effect=service_http) as service,
                patch.object(run_scrape, "dispatch_notifications", return_value=True) as notify,
            ):
                try:
                    await run_scrape.run()
                except UnicodeEncodeError as exc:
                    self.fail(f"Publication could not encode retained IDs: {exc.reason}.")

        self.assertEqual(service.call_count, 2)
        self.assertEqual(captured["body"]["state"]["snapshots"][0], initial["snapshots"][0])
        self.assertEqual(captured["body"]["snapshot"]["deals"][0]["title"], title)
        self.assertIn(title.encode("utf-8"), captured["wire"])
        self.assertIn(b'"\\ud800":1', captured["wire"])
        self.assertIn(b'"\\udfff":2', captured["wire"])
        self.assertLessEqual(len(captured["wire"]), 3 * 1024 * 1024)
        self.assertGreater(len(json.dumps(captured["body"], ensure_ascii=True).encode("utf-8")), 3 * 1024 * 1024)
        notify.assert_called_once_with(captured["body"]["snapshot"])
        validation = subprocess.run(
            [node, "--input-type=module", "-e",
             "import { validatePublicationBody, canonicalJson, utf8Bytes, MAX_JSON_BYTES } from './supabase/functions/deal-data/logic.mjs';"
             "let input = ''; for await (const chunk of process.stdin) input += chunk;"
             "const body = JSON.parse(input); validatePublicationBody(body);"
             "if (utf8Bytes(canonicalJson(body.snapshot)).byteLength > MAX_JSON_BYTES ||"
             " utf8Bytes(canonicalJson(body.state)).byteLength > MAX_JSON_BYTES) throw Error('storage byte limit');"],
            input=captured["wire"], capture_output=True, cwd=REPO_ROOT, timeout=30, check=False,
        )
        self.assertEqual(validation.returncode, 0, validation.stderr.decode("utf-8"))

    @unittest.skipIf(scraper_module.httpx is None, "httpx not installed")
    @unittest.skipUnless(shutil.which("node"), "Node.js is required for the Edge boundary check")
    async def test_oversized_source_ids_preserve_valid_publication_and_unicode_boundaries(self):
        valid_ids = ["1", "2", "x" * 128, "\U0001f6d2" * 128]
        source_ids = ["1", "x" * 129, "2", "\U0001f6d2" * 129, *valid_ids[2:]]
        html = "".join(f'<div class="dealCard" data-threadid="{thread_id}"></div>' for thread_id in source_ids)
        captured = {}

        def publish(snapshot, state, parent_version):
            captured.update({"snapshot": snapshot, "state": state, "parent_version": parent_version})
            return _publication(snapshot)

        async with scraper_module.httpx.AsyncClient(
            transport=scraper_module.httpx.MockTransport(
                lambda _request: scraper_module.httpx.Response(200, text=html)
            )
        ) as client:
            async def fetch():
                return await scraper_module.fetch_frontpage_deals(client=client)

            with (
                patch.object(run_scrape, "datetime", _FixedDateTime),
                patch.object(scraper_module, "datetime", _FixedDateTime),
                patch.object(run_scrape, "fetch_publication_context", return_value=run_scrape._empty_publication_context()),
                patch.object(run_scrape, "fetch_frontpage_deals", side_effect=fetch),
                patch.object(run_scrape, "publish_snapshot", side_effect=publish),
                patch.object(run_scrape, "dispatch_notifications", return_value=True) as notify,
            ):
                await run_scrape.run()

        self.assertEqual(captured["snapshot"]["count"], 4)
        self.assertEqual([deal["thread_id"] for deal in captured["snapshot"]["deals"]], valid_ids)
        self.assertEqual(captured["state"]["snapshots"][-1]["votes"], dict.fromkeys(valid_ids, 0))
        notify.assert_called_once_with(captured["snapshot"])
        result = subprocess.run(
            [shutil.which("node"), "--input-type=module", "-e",
             "import { validatePublicationBody } from './supabase/functions/deal-data/logic.mjs';"
             "let input = ''; for await (const chunk of process.stdin) input += chunk;"
             "validatePublicationBody(JSON.parse(input));"],
            input=json.dumps(captured), capture_output=True, text=True,
            cwd=REPO_ROOT, timeout=30, check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)

    @unittest.skipIf(scraper_module.httpx is None, "httpx not installed")
    async def test_all_oversized_source_ids_preserve_empty_scrape_fail_safe(self):
        html = "".join(
            f'<div class="dealCard" data-threadid="{thread_id}"></div>'
            for thread_id in ("x" * 129, "\U0001f6d2" * 129)
        )
        async with scraper_module.httpx.AsyncClient(
            transport=scraper_module.httpx.MockTransport(
                lambda _request: scraper_module.httpx.Response(200, text=html)
            )
        ) as client:
            async def fetch():
                return await scraper_module.fetch_frontpage_deals(client=client)

            with (
                patch.object(run_scrape, "fetch_publication_context", return_value=run_scrape._empty_publication_context()),
                patch.object(run_scrape, "fetch_frontpage_deals", side_effect=fetch),
                patch.object(run_scrape, "publish_snapshot") as publish,
                patch.object(run_scrape, "dispatch_notifications") as notify,
            ):
                await run_scrape.run()

        publish.assert_not_called()
        notify.assert_not_called()

    @unittest.skipIf(scraper_module.httpx is None, "httpx not installed")
    @unittest.skipUnless(shutil.which("node"), "Node.js is required for the Edge boundary check")
    async def test_malformed_source_counts_reach_actual_edge_publication_validation(self):
        oversized = "9" * 4301
        html = f"""<div class="dealCard" data-threadid="1" viewscount="-10">
          <span class="dealCardSocialControls__voteCount">10</span>
          <span class="dealCardSocialControls__commentsCount">-3</span>
        </div><div class="dealCard" data-threadid="2">
          <span class="dealCardSocialControls__voteCount">9007199254740992</span>
        </div><div class="dealCard" data-threadid="3">
          <span class="dealCardSocialControls__voteCount">-9007199254740992</span>
        </div><div class="dealCard" data-threadid="4">
          <span class="dealCardSocialControls__voteCount">{oversized}</span>
        </div><div class="dealCard" data-threadid="5" viewscount="9007199254740991">
          <span class="dealCardSocialControls__voteCount">-4</span>
          <span class="dealCardSocialControls__commentsCount">{oversized}</span>
        </div><div class="dealCard" data-threadid="6"></div>
        <div class="dealCard" data-threadid="7" viewscount="9007199254740992">
          <span class="dealCardSocialControls__voteCount">9007199254740991</span>
          <span class="dealCardSocialControls__commentsCount">9007199254740991</span>
        </div>"""
        initial = {
            "schema_version": 1,
            "snapshots": [{"scraped_at": "2026-07-18T12:50:00Z", "votes": {"1": -9007199254740991}}],
        }
        captured = {}

        def publish_http(request, timeout):
            captured["body"] = json.loads(request.data)
            return _Response(body=json.dumps(_publication(captured["body"]["snapshot"])).encode())

        async with scraper_module.httpx.AsyncClient(
            transport=scraper_module.httpx.MockTransport(
                lambda _request: scraper_module.httpx.Response(200, text=html)
            )
        ) as client:
            async def fetch():
                return await scraper_module.fetch_frontpage_deals(client=client)

            with (
                patch.object(run_scrape, "datetime", _FixedDateTime),
                patch.object(scraper_module, "datetime", _FixedDateTime),
                patch.object(run_scrape, "fetch_publication_context", return_value=_context(initial)),
                patch.object(run_scrape, "fetch_frontpage_deals", side_effect=fetch),
                patch.dict(os.environ, {
                    "SUPABASE_DEAL_DATA_FUNCTION_URL": "https://project.test/functions/v1/deal-data",
                    "DEAL_DATA_PUBLISH_SECRET": "test-secret",
                }, clear=True),
                patch.object(run_scrape.urllib.request, "urlopen", side_effect=publish_http),
                patch.object(run_scrape, "dispatch_notifications", return_value=True) as notify,
            ):
                await run_scrape.run()

        body = captured["body"]
        deals = {deal["thread_id"]: deal for deal in body["snapshot"]["deals"]}
        self.assertEqual(body["snapshot"]["count"], 4)
        self.assertEqual(set(deals), {"1", "5", "6", "7"})
        self.assertEqual((deals["1"]["comments"], deals["1"]["views"]), (0, 0))
        self.assertIsNone(deals["1"]["vote_delta"])
        self.assertEqual((deals["5"]["votes"], deals["5"]["comments"], deals["5"]["views"]), (-4, 0, 9007199254740991))
        self.assertEqual((deals["7"]["comments"], deals["7"]["views"]), (9007199254740991, 0))
        self.assertEqual(body["state"]["snapshots"][-1]["votes"], {"1": 10, "5": -4, "6": 0, "7": 9007199254740991})
        notify.assert_called_once_with(body["snapshot"])
        result = subprocess.run(
            [shutil.which("node"), "--input-type=module", "-e",
             "import { validatePublicationBody } from './supabase/functions/deal-data/logic.mjs';"
             "let input = ''; for await (const chunk of process.stdin) input += chunk;"
             "validatePublicationBody(JSON.parse(input));"],
            input=json.dumps(body), capture_output=True, text=True,
            cwd=REPO_ROOT, timeout=30, check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)

    @unittest.skipIf(scraper_module.httpx is None, "httpx not installed")
    async def test_all_unsafe_vote_cards_preserve_empty_scrape_fail_safe(self):
        html = """<div class="dealCard" data-threadid="1">
          <span class="dealCardSocialControls__voteCount">9007199254740992</span>
        </div>"""
        async with scraper_module.httpx.AsyncClient(
            transport=scraper_module.httpx.MockTransport(
                lambda _request: scraper_module.httpx.Response(200, text=html)
            )
        ) as client:
            async def fetch():
                return await scraper_module.fetch_frontpage_deals(client=client)

            with (
                patch.object(run_scrape, "fetch_publication_context", return_value=run_scrape._empty_publication_context()),
                patch.object(run_scrape, "fetch_frontpage_deals", side_effect=fetch),
                patch.object(run_scrape, "publish_snapshot") as publish,
                patch.object(run_scrape, "dispatch_notifications") as notify,
            ):
                await run_scrape.run()

        publish.assert_not_called()
        notify.assert_not_called()

    @unittest.skipIf(scraper_module.httpx is None, "httpx not installed")
    async def test_oversized_source_prices_do_not_block_valid_json_publication(self):
        prices = (
            ("$" + "9" * 309, "$20"),
            ("$10", "$" + "9" * 309),
            ("$1" + "0" * 308, "$1"),
            ("2 for $0.40", "$13"),
        )
        html = "".join(
            f'<div class="dealCard" data-threadid="{index}">'
            f'<span class="dealCard__price">{price}</span>'
            f'<span class="dealCard__originalPrice">{original}</span></div>'
            for index, (price, original) in enumerate(prices, start=1)
        )
        captured = {}

        def publish(snapshot, state, parent_version):
            captured["snapshot"] = json.loads(json.dumps(snapshot, allow_nan=False))
            return _publication(snapshot)

        async with scraper_module.httpx.AsyncClient(
            transport=scraper_module.httpx.MockTransport(
                lambda _request: scraper_module.httpx.Response(200, text=html)
            )
        ) as client:
            async def fetch():
                return await scraper_module.fetch_frontpage_deals(client=client)

            with (
                patch.object(run_scrape, "datetime", _FixedDateTime),
                patch.object(scraper_module, "datetime", _FixedDateTime),
                patch.object(run_scrape, "fetch_publication_context", return_value=run_scrape._empty_publication_context()),
                patch.object(run_scrape, "fetch_frontpage_deals", side_effect=fetch),
                patch.object(run_scrape, "publish_snapshot", side_effect=publish),
                patch.object(run_scrape, "dispatch_notifications", return_value=True) as notify,
            ):
                await run_scrape.run()

        deals = {deal["thread_id"]: deal for deal in captured["snapshot"]["deals"]}
        self.assertEqual(captured["snapshot"]["count"], 4)
        for thread_id in ("1", "2", "3"):
            self.assertIsNone(deals[thread_id]["discount_percentage"])
        self.assertEqual(deals["4"]["discount_percentage"], 96.9)
        notify.assert_called_once()

    @unittest.skipIf(scraper_module.httpx is None, "httpx not installed")
    async def test_malformed_card_dates_do_not_block_publication(self):
        html = """<div class="dealCard" data-threadid="1">
          <span class="dealCard__timestamp" title="999999999999 days ago">30m ago</span>
        </div><div class="dealCard" data-threadid="2">
          <span class="dealCard__timestamp" title="Today 13:30 AM">2h ago</span>
        </div><div class="dealCard" data-threadid="3">
          <span class="dealCard__timestamp">999999999999h ago</span>
        </div><div class="dealCard" data-threadid="4">
          <span class="dealCard__timestamp">Yesterday 09:00 AM</span>
        </div>"""
        captured = {}

        def publish(snapshot, state, parent_version):
            captured.update({"snapshot": snapshot, "state": state})
            return _publication(snapshot)

        async with scraper_module.httpx.AsyncClient(
            transport=scraper_module.httpx.MockTransport(
                lambda _request: scraper_module.httpx.Response(200, text=html)
            )
        ) as client:
            async def fetch():
                return await scraper_module.fetch_frontpage_deals(client=client)

            with (
                patch.object(run_scrape, "datetime", _FixedDateTime),
                patch.object(scraper_module, "datetime", _FixedDateTime),
                patch.object(run_scrape, "fetch_publication_context", return_value=run_scrape._empty_publication_context()),
                patch.object(run_scrape, "fetch_frontpage_deals", side_effect=fetch),
                patch.object(run_scrape, "publish_snapshot", side_effect=publish),
                patch.object(run_scrape, "dispatch_notifications", return_value=True) as notify,
            ):
                await run_scrape.run()

        deals = {deal["thread_id"]: deal for deal in captured["snapshot"]["deals"]}
        self.assertEqual(captured["snapshot"]["count"], 4)
        self.assertEqual(deals["1"]["posted_time"], "2026-07-18T12:30:00Z")
        self.assertEqual(deals["2"]["posted_time"], "2026-07-18T11:00:00Z")
        self.assertEqual(deals["3"]["posted_time"], "2026-07-18T13:00:00Z")
        self.assertEqual(deals["4"]["posted_time"], "2026-07-17T09:00:00Z")
        self.assertEqual(captured["state"]["snapshots"][-1]["votes"], {"1": 0, "2": 0, "3": 0, "4": 0})
        notify.assert_called_once_with(captured["snapshot"])

    @unittest.skipIf(scraper_module.httpx is None, "httpx not installed")
    async def test_frontpage_card_text_and_posted_ages_reach_publication(self):
        html = """<div class="dealCard" data-threadid="1">
          <a class="dealCard__title" href="/f/1">Premium <span>USB</span> Cable with Wi<span>Fi</span></a>
          <span class="dealCard__storeLink">Best <b>Buy</b></span>
          <span class="dealCard__price">Free <span>w/</span> $35+ purchase</span>
          <span class="dealCard__originalPrice">Was <b>$50</b></span>
          <span class="dealCard__timestamp" title="unknown date">30m ago</span>
        </div><div class="dealCard" data-threadid="2">
          <a class="dealCard__title" href="/f/2">Two-day-old deal</a>
          <span class="dealCard__price">$<b>1</b>0</span>
          <span class="dealCard__timestamp">2 days <b>ago</b></span>
        </div>"""
        captured = {}
        requests = []

        def frontpage(request):
            requests.append(request.url.path)
            return scraper_module.httpx.Response(200, text=html)

        def publish(snapshot, state, parent_version):
            captured.update({"snapshot": snapshot, "state": state})
            return _publication(snapshot)

        async with scraper_module.httpx.AsyncClient(
            transport=scraper_module.httpx.MockTransport(frontpage)
        ) as client:
            async def fetch():
                return await scraper_module.fetch_frontpage_deals(client=client)

            with (
                patch.object(run_scrape, "datetime", _FixedDateTime),
                patch.object(scraper_module, "datetime", _FixedDateTime),
                patch.object(run_scrape, "fetch_publication_context", return_value=run_scrape._empty_publication_context()),
                patch.object(run_scrape, "fetch_frontpage_deals", side_effect=fetch),
                patch.object(run_scrape, "publish_snapshot", side_effect=publish),
                patch.object(run_scrape, "dispatch_notifications", return_value=True),
            ):
                await run_scrape.run()

        self.assertEqual(requests, ["/"])
        deals = {deal["thread_id"]: deal for deal in captured["snapshot"]["deals"]}
        self.assertEqual(deals["1"]["title"], "Premium USB Cable with WiFi")
        self.assertEqual(deals["1"]["store"], "Best Buy")
        self.assertEqual(deals["1"]["price"], "Free w/ $35+ purchase")
        self.assertEqual(deals["1"]["original_price"], "Was $50")
        self.assertEqual(deals["1"]["posted_time"], "2026-07-18T12:30:00Z")
        self.assertEqual(deals["2"]["price"], "$10")
        self.assertEqual(deals["2"]["posted_label"], "2 days ago")
        self.assertEqual(deals["2"]["posted_time"], "2026-07-16T13:00:00Z")
        self.assertEqual(captured["snapshot"]["count"], 2)
        self.assertEqual(captured["state"]["snapshots"][-1]["votes"], {"1": 0, "2": 0})

    @unittest.skipIf(scraper_module.httpx is None, "httpx not installed")
    @unittest.skipUnless(shutil.which("node"), "Node.js is required for the Edge boundary check")
    async def test_line_break_card_text_and_noon_age_reach_actual_edge_publication(self):
        html = """<div class="dealCard" data-threadid="1">
          <a class="dealCard__title" href="/f/1">Premium<br>USB Cable with Wi<span>Fi</span></a>
          <span class="dealCard__storeLink">Best<br>Buy</span>
          <span class="dealCard__price">$<b>1</b>0<br>after rebate</span>
          <span class="dealCard__originalPrice">Was<br>$50</span>
          <span class="dealCard__timestamp">Today<br>12:00 PM</span>
        </div><div class="dealCard" data-threadid="2">
          <a class="dealCard__title" href="/f/2">Wi<span>Fi</span> neighbor</a>
          <span class="dealCard__price">$<b>1</b>0</span>
          <span class="dealCard__timestamp">Today 12:00 PM</span>
        </div>"""
        captured = {}
        requests = []

        def frontpage(request):
            requests.append(request.url.path)
            return scraper_module.httpx.Response(200, content=html.encode("utf-8"))

        def publish_http(request, timeout):
            captured["wire"] = request.data
            captured["body"] = json.loads(request.data)
            return _Response(body=json.dumps(_publication(captured["body"]["snapshot"])).encode("utf-8"))

        async with scraper_module.httpx.AsyncClient(transport=scraper_module.httpx.MockTransport(frontpage)) as client:
            async def fetch():
                return await scraper_module.fetch_frontpage_deals(client=client)

            with (
                patch.object(run_scrape, "datetime", _FixedDateTime),
                patch.object(scraper_module, "datetime", _FixedDateTime),
                patch.object(run_scrape, "fetch_publication_context", return_value=run_scrape._empty_publication_context()),
                patch.object(run_scrape, "fetch_frontpage_deals", side_effect=fetch),
                patch.dict(os.environ, {
                    "SUPABASE_DEAL_DATA_FUNCTION_URL": "https://project.test/functions/v1/deal-data",
                    "DEAL_DATA_PUBLISH_SECRET": "test-secret",
                }, clear=True),
                patch.object(run_scrape.urllib.request, "urlopen", side_effect=publish_http) as publish,
                patch.object(run_scrape, "dispatch_notifications", return_value=True) as notify,
            ):
                await run_scrape.run()

        self.assertEqual(requests, ["/"])
        snapshot = captured["body"]["snapshot"]
        first, second = snapshot["deals"]
        self.assertEqual([first["thread_id"], second["thread_id"]], ["1", "2"])
        self.assertEqual(first["title"], "Premium USB Cable with WiFi")
        self.assertEqual(first["store"], "Best Buy")
        self.assertEqual(first["price"], "$10 after rebate")
        self.assertEqual(first["original_price"], "Was $50")
        self.assertEqual(first["posted_label"], "Today 12:00 PM")
        self.assertEqual(first["posted_time"], "2026-07-18T12:00:00Z")
        self.assertEqual(second["title"], "WiFi neighbor")
        self.assertEqual(second["price"], "$10")
        self.assertEqual(second["posted_time"], "2026-07-18T12:00:00Z")
        self.assertEqual(snapshot["count"], 2)
        self.assertEqual(captured["body"]["state"]["snapshots"][-1]["votes"], {"1": 0, "2": 0})
        publish.assert_called_once()
        notify.assert_called_once_with(snapshot)
        result = subprocess.run(
            [shutil.which("node"), "--input-type=module", "-e",
             "import { validatePublicationBody } from './supabase/functions/deal-data/logic.mjs';"
             "let input = ''; for await (const chunk of process.stdin) input += chunk;"
             "validatePublicationBody(JSON.parse(input));"],
            input=captured["wire"], capture_output=True, cwd=REPO_ROOT, timeout=30, check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr.decode("utf-8"))

    @unittest.skipIf(scraper_module.httpx is None, "httpx not installed")
    async def test_frontpage_signed_votes_and_compound_age_reach_publication(self):
        html = """<div class="dealCard" data-threadid="1">
          <a class="dealCard__title" href="/f/1-falling">Falling deal</a>
          <span class="dealCardSocialControls__voteCount">-5</span>
          <span class="dealCard__timestamp">2h 30m ago</span>
        </div>"""
        initial = {
            "schema_version": 1,
            "snapshots": [{"scraped_at": "2026-07-18T12:50:00Z", "votes": {"1": -1}}],
        }
        captured = {}
        requests = []

        def frontpage(request):
            requests.append(request.url.path)
            return scraper_module.httpx.Response(200, text=html)

        def publish(snapshot, state, parent_version):
            captured.update({"snapshot": snapshot, "state": state})
            return _publication(snapshot)

        async with scraper_module.httpx.AsyncClient(
            transport=scraper_module.httpx.MockTransport(frontpage)
        ) as client:
            async def fetch():
                return await scraper_module.fetch_frontpage_deals(client=client)

            with (
                patch.object(run_scrape, "datetime", _FixedDateTime),
                patch.object(scraper_module, "datetime", _FixedDateTime),
                patch.object(run_scrape, "fetch_publication_context", return_value=_context(initial)),
                patch.object(run_scrape, "fetch_frontpage_deals", side_effect=fetch),
                patch.object(run_scrape, "publish_snapshot", side_effect=publish),
                patch.object(run_scrape, "dispatch_notifications", return_value=True),
            ):
                await run_scrape.run()

        self.assertEqual(requests, ["/"])
        deal = captured["snapshot"]["deals"][0]
        self.assertEqual(deal["votes"], -5)
        self.assertEqual(deal["vote_delta"], -4)
        self.assertEqual(deal["recent_velocity"], -24.0)
        self.assertIsNone(deal["velocity_label"])
        self.assertEqual(deal["posted_time"], "2026-07-18T10:30:00Z")
        self.assertEqual(deal["momentum_story"]["sparkline_votes"][-1], -5)
        self.assertEqual(captured["state"]["snapshots"][-1]["votes"], {"1": -5})

    async def test_malformed_notification_url_preserves_successful_run(self):
        output = io.StringIO()
        with (
            patch.dict(
                os.environ,
                {
                    "SUPABASE_NOTIFICATION_PROCESS_URL": "not-a-url",
                    "SCRAPE_DISPATCH_SECRET": "fixture-secret",
                },
                clear=True,
            ),
            patch.object(run_scrape, "datetime", _FixedDateTime),
            patch.object(run_scrape, "fetch_publication_context", return_value=run_scrape._empty_publication_context()),
            patch.object(run_scrape, "fetch_frontpage_deals", return_value=[_fake_deal("1", 10)]),
            patch.object(
                run_scrape,
                "publish_snapshot",
                side_effect=lambda snapshot, _state, _parent: _publication(snapshot),
            ) as publish,
            patch.object(run_scrape.urllib.request, "urlopen") as urlopen,
            redirect_stdout(output),
        ):
            await run_scrape.run()

        publish.assert_called_once()
        urlopen.assert_not_called()
        self.assertIn("WARNING: notification dispatch failed:", output.getvalue())
        self.assertIn("Scraped 1 deals from the frontpage.", output.getvalue())

    async def test_repeated_frontpage_cards_publish_one_observation_per_deal(self):
        fixture = (Path(__file__).parent / "fixtures" / "frontpage_sample.html").read_text()
        html = fixture.replace("</body>", fixture + "</body>")
        parsed_deals = parse_deals(html, scraped_at=FIXED_NOW)
        captured = {}

        def publish(snapshot, state, parent_version):
            captured.update({"snapshot": snapshot, "state": state})
            return _publication(snapshot)

        with (
            patch.object(run_scrape, "datetime", _FixedDateTime),
            patch.object(run_scrape, "fetch_publication_context", return_value=run_scrape._empty_publication_context()),
            patch.object(run_scrape, "fetch_frontpage_deals", return_value=parsed_deals),
            patch.object(run_scrape, "publish_snapshot", side_effect=publish),
            patch.object(run_scrape, "dispatch_notifications", return_value=True) as notify,
        ):
            await run_scrape.run()

        snapshot = captured["snapshot"]
        self.assertEqual(snapshot["count"], 3)
        self.assertEqual(len(snapshot["deals"]), 3)
        self.assertEqual(
            {deal["thread_id"]: deal["votes"] for deal in snapshot["deals"]},
            {"1001": 128, "1002": 3, "1003": 1},
        )
        self.assertEqual(captured["state"]["snapshots"][-1]["votes"], {"1001": 128, "1002": 3, "1003": 1})
        notify.assert_called_once_with(snapshot)

    async def test_first_run_publishes_baseline_then_dispatches_same_snapshot(self):
        calls = []
        published = {}

        def publish(snapshot, state, parent_version):
            calls.append("publish")
            published.update({"snapshot": snapshot, "state": state, "parent_version": parent_version})
            return _publication(snapshot)

        def notify(snapshot):
            calls.append("notify")
            self.assertIs(snapshot, published["snapshot"])
            return True

        with (
            patch.object(run_scrape, "datetime", _FixedDateTime),
            patch.object(run_scrape, "fetch_publication_context", return_value=run_scrape._empty_publication_context()),
            patch.object(run_scrape, "fetch_frontpage_deals", return_value=[_fake_deal("1", 10)]),
            patch.object(run_scrape, "publish_snapshot", side_effect=publish),
            patch.object(run_scrape, "dispatch_notifications", side_effect=notify),
        ):
            await run_scrape.run()

        self.assertEqual(calls, ["publish", "notify"])
        self.assertIsNone(published["parent_version"])
        self.assertEqual(published["snapshot"]["count"], 1)
        self.assertEqual(published["snapshot"]["deals"][0]["thread_id"], "1")
        self.assertIsNone(published["snapshot"]["deals"][0]["recent_velocity"])
        self.assertEqual(
            published["snapshot"]["deals"][0]["momentum_story"],
            {"sparkline_votes": [None] * 15 + [10]},
        )
        self.assertEqual(
            published["state"]["snapshots"][-1],
            {"scraped_at": "2026-07-18T13:00:00Z", "votes": {"1": 10}},
        )

    async def test_second_run_exposes_updated_velocity(self):
        initial = {
            "schema_version": 1,
            "snapshots": [{"scraped_at": "2026-07-18T12:50:00Z", "votes": {"1": 8}}],
        }
        captured = {}

        def publish(snapshot, state, parent_version):
            captured.update({"snapshot": snapshot, "state": state, "parent_version": parent_version})
            return _publication(snapshot)

        with (
            patch.object(run_scrape, "datetime", _FixedDateTime),
            patch.object(run_scrape, "fetch_publication_context", return_value=_context(initial)),
            patch.object(run_scrape, "fetch_frontpage_deals", return_value=[_fake_deal("1", 10)]),
            patch.object(run_scrape, "publish_snapshot", side_effect=publish),
            patch.object(run_scrape, "dispatch_notifications", return_value=True),
        ):
            await run_scrape.run()

        deal = captured["snapshot"]["deals"][0]
        self.assertEqual(deal["vote_delta"], 2)
        self.assertEqual(deal["recent_velocity"], 12.0)
        self.assertEqual(deal["velocity_label"], "warming")
        self.assertEqual(deal["momentum_story"]["sparkline_votes"][-1], 10)
        self.assertEqual(len(deal["momentum_story"]["sparkline_votes"]), 16)
        self.assertEqual(len(captured["state"]["snapshots"]), 2)
        self.assertEqual(set(captured["state"]), {"schema_version", "snapshots"})
        self.assertEqual(set(captured["state"]["snapshots"][-1]), {"scraped_at", "votes"})
        self.assertEqual(captured["parent_version"], PARENT_VERSION)

    async def test_empty_scrape_leaves_current_publication_untouched(self):
        with (
            patch.object(run_scrape, "fetch_publication_context", return_value=run_scrape._empty_publication_context()),
            patch.object(run_scrape, "fetch_frontpage_deals", return_value=[]),
            patch.object(run_scrape, "publish_snapshot") as publish,
            patch.object(run_scrape, "dispatch_notifications") as notify,
        ):
            await run_scrape.run()
        publish.assert_not_called()
        notify.assert_not_called()

    async def test_publish_failure_is_fatal_and_blocks_notifications(self):
        with (
            patch.object(run_scrape, "datetime", _FixedDateTime),
            patch.object(run_scrape, "fetch_publication_context", return_value=run_scrape._empty_publication_context()),
            patch.object(run_scrape, "fetch_frontpage_deals", return_value=[_fake_deal("1", 10)]),
            patch.object(run_scrape, "publish_snapshot", side_effect=run_scrape.DealDataError("offline")),
            patch.object(run_scrape, "dispatch_notifications") as notify,
        ):
            with self.assertRaisesRegex(run_scrape.DealDataError, "offline"):
                await run_scrape.run()
        notify.assert_not_called()

    async def test_notification_failure_does_not_undo_successful_publish(self):
        with (
            patch.object(run_scrape, "datetime", _FixedDateTime),
            patch.object(run_scrape, "fetch_publication_context", return_value=run_scrape._empty_publication_context()),
            patch.object(run_scrape, "fetch_frontpage_deals", return_value=[_fake_deal("1", 10)]),
            patch.object(
                run_scrape,
                "publish_snapshot",
                side_effect=lambda snapshot, _state, _parent_version: _publication(snapshot),
            ),
            patch.object(run_scrape, "dispatch_notifications", return_value=False) as notify,
        ):
            await run_scrape.run()
        notify.assert_called_once()


    async def test_native_bad_notification_status_is_best_effort_after_actual_publication(self):
        events = []
        published = []
        notification_results = []
        responses = []
        output = io.StringIO()
        dispatch = run_scrape.dispatch_notifications

        def service_http(request, timeout):
            if request.get_method() == "GET":
                raw = b"HTTP/1.1 204 No Content\r\n\r\n"
            elif request.full_url.endswith("/publish"):
                published.append(json.loads(request.data))
                events.append("publish")
                body = json.dumps(_publication(published[-1]["snapshot"])).encode("utf-8")
                raw = b"HTTP/1.1 200 OK\r\nContent-Length: " + str(len(body)).encode() + b"\r\n\r\n" + body
            else:
                self.assertEqual(events, ["publish"], "notification transport follows successful publication")
                self.assertEqual(json.loads(request.data), published[0]["snapshot"])
                events.append("notify")
                raw = b"invalid-status\r\n\r\n"
            response = _native_http_response(raw)
            responses.append(response)
            self.addCleanup(response.close)
            response.begin()
            return response

        def record_notification(snapshot):
            result = dispatch(snapshot)
            notification_results.append(result)
            return result

        with (
            patch.object(run_scrape, "datetime", _FixedDateTime),
            patch.object(run_scrape, "fetch_frontpage_deals", return_value=[_fake_deal("1", 10)]),
            patch.dict(os.environ, {
                "SUPABASE_DEAL_DATA_FUNCTION_URL": "https://fixture.test/deal-data",
                "DEAL_DATA_PUBLISH_SECRET": "fixture-secret",
                "SUPABASE_NOTIFICATION_PROCESS_URL": "https://fixture.test/notify",
                "SCRAPE_DISPATCH_SECRET": "fixture-secret",
            }, clear=True),
            patch.object(run_scrape.urllib.request, "urlopen", side_effect=service_http),
            patch.object(run_scrape, "dispatch_notifications", side_effect=record_notification),
            redirect_stdout(output),
        ):
            await run_scrape.run()

        self.assertEqual(events, ["publish", "notify"])
        self.assertEqual(notification_results, [False])
        self.assertEqual(len(published), 1)
        self.assertEqual(published[0]["snapshot"]["count"], 1)
        self.assertTrue(all(response.isclosed() for response in responses[:2]))
        self.assertIn(f"Published immutable snapshot {'b' * 64}.", output.getvalue())
        self.assertIn("WARNING: notification dispatch failed:", output.getvalue())
        self.assertIn("Scraped 1 deals from the frontpage.", output.getvalue())


class TestDealDataHttp(unittest.TestCase):
    def test_native_http_parser_failures_are_classified_at_state_and_publish_boundaries(self):
        for operation in ("state", "publish"):
            for raw, expected_cause in (
                (b"invalid-status\r\n\r\n", http.client.BadStatusLine),
                (b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nabc", http.client.IncompleteRead),
            ):
                response = _native_http_response(raw)
                self.addCleanup(response.close)

                def service_http(_request, timeout):
                    response.begin()
                    return response

                with (
                    self.subTest(operation=operation, exception=expected_cause.__name__),
                    patch.dict(os.environ, {
                        "SUPABASE_DEAL_DATA_FUNCTION_URL": "https://fixture.test/deal-data",
                        "DEAL_DATA_PUBLISH_SECRET": "fixture-secret",
                    }, clear=True),
                    patch.object(run_scrape.urllib.request, "urlopen", side_effect=service_http),
                ):
                    with self.assertRaisesRegex(run_scrape.DealDataError, "failed") as caught:
                        if operation == "state":
                            run_scrape.fetch_publication_context()
                        else:
                            run_scrape.publish_snapshot(
                                {"scraped_at": "2026-07-18T13:00:00Z", "count": 0, "deals": []},
                                run_scrape._empty_state(), None,
                            )
                    self.assertIsInstance(caught.exception.__cause__, expected_cause)
                    if expected_cause is http.client.IncompleteRead:
                        self.assertTrue(response.isclosed(), "failed body reads close the response context")

    def test_native_truncated_error_body_does_not_replace_http_failure_status(self):
        for operation in ("state", "publish"):
            response = _native_http_response(
                b"HTTP/1.1 503 Service Unavailable\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nabc"
            )
            response.begin()
            error = run_scrape.urllib.error.HTTPError("https://fixture.test/deal-data", 503,
                                                     "Service Unavailable", response.headers, response)
            self.addCleanup(error.close)
            with (
                self.subTest(operation=operation),
                patch.dict(os.environ, {
                    "SUPABASE_DEAL_DATA_FUNCTION_URL": "https://fixture.test/deal-data",
                    "DEAL_DATA_PUBLISH_SECRET": "fixture-secret",
                }, clear=True),
                patch.object(run_scrape.urllib.request, "urlopen", side_effect=error),
            ):
                with self.assertRaisesRegex(run_scrape.DealDataError, "HTTP 503") as caught:
                    if operation == "state":
                        run_scrape.fetch_publication_context()
                    else:
                        run_scrape.publish_snapshot(
                            {"scraped_at": "2026-07-18T13:00:00Z", "count": 0, "deals": []},
                            run_scrape._empty_state(), None,
                        )
                self.assertIs(caught.exception.__cause__, error)

    def test_service_response_byte_limit_is_inclusive_and_closes_oversized_bodies(self):
        maximum = 3 * 1024 * 1024
        snapshot = {"scraped_at": "2026-07-18T13:00:00Z", "count": 0, "deals": []}
        state = {"schema_version": 1, "snapshots": [
            {"scraped_at": "2026-07-18T12:50:00Z", "votes": {"old-🛒": 1}},
        ]}

        class TrackedResponse(_Response):
            def __init__(self, body):
                super().__init__(body=body)
                self.amounts = []
                self.closed = False

            def read(self, amount=-1):
                self.amounts.append(amount)
                return super().read(amount)

            def __exit__(self, *_args):
                self.closed = True
                return False

        for operation, result in (("state", _context(state)), ("publish", _publication(snapshot))):
            encoded = json.dumps(result, ensure_ascii=False).encode("utf-8")
            for extra in (0, 1, maximum):
                response = TrackedResponse(encoded + b" " * (maximum + extra - len(encoded)))
                with (
                    self.subTest(operation=operation, extra=extra),
                    patch.dict(os.environ, {
                        "SUPABASE_DEAL_DATA_FUNCTION_URL": "https://project.test/functions/v1/deal-data",
                        "DEAL_DATA_PUBLISH_SECRET": "test-secret",
                    }, clear=True),
                    patch.object(run_scrape.urllib.request, "urlopen", return_value=response),
                ):
                    def request():
                        if operation == "state":
                            return run_scrape.fetch_publication_context()
                        return run_scrape.publish_snapshot(snapshot, run_scrape._empty_state(), None)

                    if extra:
                        with self.assertRaisesRegex(run_scrape.DealDataError, "response.*too large"):
                            request()
                    else:
                        self.assertEqual(request(), result)
                    self.assertEqual(response.amounts, [maximum + 1], "HTTP reads stay bounded in bytes")
                    self.assertTrue(response.closed, "service response closes on success or rejection")

    def test_deep_response_json_is_classified_at_state_and_publish_boundaries(self):
        response = _Response(body=b"[" * 10000 + b"0" + b"]" * 10000)
        for operation in ("state", "publish"):
            with (
                self.subTest(operation=operation),
                patch.dict(os.environ, {
                    "SUPABASE_DEAL_DATA_FUNCTION_URL": "https://project.test/functions/v1/deal-data",
                    "DEAL_DATA_PUBLISH_SECRET": "test-secret",
                }, clear=True),
                patch.object(run_scrape.urllib.request, "urlopen", return_value=response),
            ):
                with self.assertRaisesRegex(run_scrape.DealDataError, "invalid") as caught:
                    if operation == "state":
                        run_scrape.fetch_publication_context()
                    else:
                        run_scrape.publish_snapshot(
                            {"scraped_at": "2026-07-18T13:00:00Z", "count": 0, "deals": []},
                            run_scrape._empty_state(), None,
                        )
                self.assertIsInstance(caught.exception.__cause__, RecursionError)

    def test_publish_oversized_json_integer_is_classified_as_invalid_service_response(self):
        response = _Response(body=b'{"unexpected":' + b"9" * 4301 + b"}")
        with (
            patch.dict(os.environ, {
                "SUPABASE_DEAL_DATA_FUNCTION_URL": "https://project.test/functions/v1/deal-data",
                "DEAL_DATA_PUBLISH_SECRET": "test-secret",
            }, clear=True),
            patch.object(run_scrape.urllib.request, "urlopen", return_value=response),
        ):
            with self.assertRaisesRegex(run_scrape.DealDataError, "invalid JSON") as caught:
                run_scrape.publish_snapshot(
                    {"scraped_at": "2026-07-18T13:00:00Z", "count": 0, "deals": []},
                    run_scrape._empty_state(), None,
                )
        self.assertIsInstance(caught.exception.__cause__, ValueError)

    def test_malformed_remote_schema_and_timezone_overflow_fail_with_deal_data_error(self):
        for schema, stamp in (
            (True, "2026-07-18T12:50:00Z"),
            (1, "0001-01-01T00:00:00+01:00"),
            (1, "9999-12-31T23:59:59-01:00"),
        ):
            context = _context({
                "schema_version": schema,
                "snapshots": [{"scraped_at": stamp, "votes": {"1": 8}}],
            })
            with (
                self.subTest(schema=schema, stamp=stamp),
                patch.dict(os.environ, {
                    "SUPABASE_DEAL_DATA_FUNCTION_URL": "https://project.test/functions/v1/deal-data",
                    "DEAL_DATA_PUBLISH_SECRET": "test-secret",
                }, clear=True),
                patch.object(run_scrape.urllib.request, "urlopen", return_value=_Response(body=json.dumps(context).encode())),
            ):
                with self.assertRaisesRegex(run_scrape.DealDataError, "invalid"):
                    run_scrape.fetch_publication_context()

    def test_missing_required_config_fails_closed(self):
        with patch.dict(os.environ, {}, clear=True):
            with self.assertRaisesRegex(run_scrape.DealDataError, "Missing required"):
                run_scrape.fetch_publication_context()

    def test_http_204_bootstraps_empty_state(self):
        with (
            patch.dict(
                os.environ,
                {
                    "SUPABASE_DEAL_DATA_FUNCTION_URL": "https://project.test/functions/v1/deal-data/",
                    "DEAL_DATA_PUBLISH_SECRET": "secret",
                },
                clear=True,
            ),
            patch.object(run_scrape.urllib.request, "urlopen", return_value=_Response(status=204)) as urlopen,
        ):
            self.assertEqual(run_scrape.fetch_publication_context(), run_scrape._empty_publication_context())
        request = urlopen.call_args.args[0]
        self.assertEqual(request.full_url, "https://project.test/functions/v1/deal-data/state")
        self.assertEqual(request.get_header("X-deal-data-secret"), "secret")

    def test_corrupt_remote_state_is_fatal_not_a_silent_reset(self):
        response = _Response(body=b'{"parent_version":"bad","state_version":"bad","state":{}}')
        with (
            patch.dict(
                os.environ,
                {
                    "SUPABASE_DEAL_DATA_FUNCTION_URL": "https://project.test/functions/v1/deal-data",
                    "DEAL_DATA_PUBLISH_SECRET": "secret",
                },
                clear=True,
            ),
            patch.object(run_scrape.urllib.request, "urlopen", return_value=response),
        ):
            with self.assertRaisesRegex(run_scrape.DealDataError, "invalid"):
                run_scrape.fetch_publication_context()

    def test_state_response_preserves_parent_and_recovery_versions(self):
        state = {
            "schema_version": 1,
            "snapshots": [{"scraped_at": "2026-07-18T12:50:00Z", "votes": {"1": 8}}],
        }
        context = _context(state, parent_version="a" * 64, state_version="c" * 64)
        with (
            patch.dict(
                os.environ,
                {
                    "SUPABASE_DEAL_DATA_FUNCTION_URL": "https://project.test/functions/v1/deal-data",
                    "DEAL_DATA_PUBLISH_SECRET": "secret",
                },
                clear=True,
            ),
            patch.object(
                run_scrape.urllib.request,
                "urlopen",
                return_value=_Response(body=json.dumps(context).encode()),
            ),
        ):
            self.assertEqual(run_scrape.fetch_publication_context(), context)

    def test_publish_sends_snapshot_and_state_contract(self):
        state = {
            "schema_version": 1,
            "snapshots": [{"scraped_at": "2026-07-18T13:00:00Z", "votes": {"1": 10}}],
        }
        snapshot = {
            "scraped_at": "2026-07-18T13:00:00Z",
            "count": 1,
            "deals": [{"thread_id": "1", "votes": 10}],
        }
        result = _publication(snapshot)
        with (
            patch.dict(
                os.environ,
                {
                    "SUPABASE_DEAL_DATA_FUNCTION_URL": "https://project.test/functions/v1/deal-data",
                    "DEAL_DATA_PUBLISH_SECRET": "secret",
                },
                clear=True,
            ),
            patch.object(
                run_scrape.urllib.request,
                "urlopen",
                return_value=_Response(body=json.dumps(result).encode()),
            ) as urlopen,
        ):
            self.assertEqual(run_scrape.publish_snapshot(snapshot, state, PARENT_VERSION), result)
        request = urlopen.call_args.args[0]
        self.assertEqual(request.full_url, "https://project.test/functions/v1/deal-data/publish")
        self.assertEqual(request.get_method(), "POST")
        self.assertEqual(request.get_header("X-deal-data-secret"), "secret")
        self.assertEqual(
            json.loads(request.data),
            {"parent_version": PARENT_VERSION, "snapshot": snapshot, "state": state},
        )


class TestNotificationDispatch(unittest.TestCase):
    def test_skips_when_not_configured(self):
        with patch.dict(os.environ, {}, clear=True):
            self.assertFalse(run_scrape.dispatch_notifications({"scraped_at": "now", "deals": []}))

    def test_posts_snapshot_with_shared_secret(self):
        response = MagicMock()
        response.status = 200
        response.__enter__.return_value = response
        response.__exit__.return_value = False
        snapshot = {"scraped_at": "2026-07-11T00:00:00Z", "deals": [{"thread_id": "1"}], "count": 1}
        with (
            patch.dict(
                os.environ,
                {
                    "SUPABASE_NOTIFICATION_PROCESS_URL": "https://example.test/process",
                    "SCRAPE_DISPATCH_SECRET": "secret",
                },
                clear=True,
            ),
            patch.object(run_scrape.urllib.request, "urlopen", return_value=response) as urlopen,
        ):
            self.assertTrue(run_scrape.dispatch_notifications(snapshot))

        request = urlopen.call_args.args[0]
        self.assertEqual(request.full_url, "https://example.test/process")
        self.assertEqual(request.get_header("X-scrape-secret"), "secret")
        self.assertEqual(json.loads(request.data), snapshot)


if __name__ == "__main__":
    unittest.main()
