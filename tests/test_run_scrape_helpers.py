"""Tests for the compact, versioned scraper state contract."""

import http.client
import io
import json
import shutil
import subprocess
import sys
import unittest
import urllib.error
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import MagicMock

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT))
sys.path.insert(0, str(REPO_ROOT / "scripts"))

from run_scrape import (
    MAX_SNAPSHOTS,
    STATE_SCHEMA_VERSION,
    append_compact_snapshot,
    build_compact_snapshot,
    validate_compact_state,
    validate_publication_context,
    _error_detail,
)


def _timestamp(index):
    value = datetime(2026, 7, 18, tzinfo=timezone.utc) + timedelta(minutes=10 * index)
    return value.isoformat().replace("+00:00", "Z")


class TestHttpErrorDetail(unittest.TestCase):
    def test_truncated_native_error_body_preserves_the_http_status_boundary(self):
        socket = MagicMock()
        socket.makefile.return_value = io.BytesIO(
            b"HTTP/1.1 503 Service Unavailable\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nabc"
        )
        with http.client.HTTPResponse(socket) as response:
            response.begin()
            error = urllib.error.HTTPError("https://fixture.test/state", 503, "Service Unavailable",
                                           response.headers, response)
            self.assertEqual(_error_detail(error), "")
        self.assertTrue(response.isclosed())


class TestCompactState(unittest.TestCase):
    @unittest.skipUnless(shutil.which("node"), "Node.js is required for the Edge boundary check")
    def test_edge_nanosecond_state_remains_consumable_without_rewriting_timestamps(self):
        states = []
        for first, second in (
            ("0001-01-01T00:00:00.000000001Z", "0001-01-01T00:00:00.000000002Z"),
            ("1969-12-31T23:59:59.999999998Z", "1969-12-31T23:59:59.999999999Z"),
            ("2026-07-18T12:00:00.0000001Z", "2026-07-18T12:00:00.00000020Z"),
            ("9999-12-31T23:59:59.999999998Z", "9999-12-31T23:59:59.999999999Z"),
        ):
            states.append({"schema_version": 1, "snapshots": [
                {"scraped_at": first, "votes": {"1": 1}},
                {"scraped_at": second, "votes": {"1": 2}},
            ]})
        result = subprocess.run(
            [shutil.which("node"), "--input-type=module", "-e",
             "import { validateCompactState, canonicalJson } from './supabase/functions/deal-data/logic.mjs';"
             "let input = ''; for await (const chunk of process.stdin) input += chunk;"
             "const states = JSON.parse(input); states.forEach(state => validateCompactState(state));"
             "console.log(canonicalJson(states));"],
            input=json.dumps(states), capture_output=True, text=True, cwd=REPO_ROOT, timeout=30, check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        for expected, state in zip(states, json.loads(result.stdout), strict=True):
            with self.subTest(first=expected["snapshots"][0]["scraped_at"]):
                self.assertIs(validate_compact_state(state), state)
                self.assertEqual(state, expected)
                context = {"parent_version": "a" * 64, "state_version": "a" * 64, "state": state}
                self.assertIs(validate_publication_context(context), context)

    def test_nanosecond_append_preserves_order_and_raw_strings(self):
        first = "2026-07-18T12:00:00.1Z"
        second = "2026-07-18T13:00:00.100000001+01:00"
        third = "2026-07-18T12:00:00.100000002Z"
        state = {"schema_version": 1, "snapshots": [{"scraped_at": first, "votes": {"1": 1}}]}
        second_snapshot = build_compact_snapshot(second, [{"thread_id": "1", "votes": 2}])
        appended = append_compact_snapshot(state, second_snapshot)
        result = append_compact_snapshot(appended, {"scraped_at": third, "votes": {"1": 3}})
        self.assertEqual([item["scraped_at"] for item in result["snapshots"]], [first, second, third])
        self.assertEqual(state["snapshots"], [{"scraped_at": first, "votes": {"1": 1}}])
        for stamp in ("2026-07-18T12:00:00.100000002Z", "2026-07-18T12:00:00.100000001Z"):
            with self.subTest(stamp=stamp), self.assertRaisesRegex(ValueError, "must be newer"):
                append_compact_snapshot(result, {"scraped_at": stamp, "votes": {"1": 4}})

    def test_nanosecond_state_still_rejects_equal_instants_and_reversal(self):
        for first, second in (
            ("2026-07-18T12:00:00.1Z", "2026-07-18T13:00:00.100000000+01:00"),
            ("2026-07-18T12:00:00.000000002Z", "2026-07-18T12:00:00.000000001Z"),
        ):
            state = {"schema_version": 1, "snapshots": [
                {"scraped_at": first, "votes": {}}, {"scraped_at": second, "votes": {}},
            ]}
            with self.subTest(first=first), self.assertRaisesRegex(ValueError, "strictly chronological"):
                validate_compact_state(state)

    @unittest.skipUnless(shutil.which("node"), "Node.js is required for the Edge boundary check")
    def test_edge_and_python_agree_on_calendar_dates(self):
        timestamps = [
            "2026-02-29T12:00:00Z", "2026-02-30T12:00:00Z",
            "2026-04-31T12:00:00Z", "2026-07-18T24:00:00Z",
            "0000-01-01T00:00:00Z", "0001-01-01T00:00:00Z",
            "2024-02-29T12:00:00.123456789Z", "2026-09-20T12:00:00Z",
        ]
        result = subprocess.run(
            [shutil.which("node"), "--input-type=module", "-e",
             "import { isIsoUtc } from './supabase/functions/deal-data/logic.mjs';"
             "let input = ''; for await (const chunk of process.stdin) input += chunk;"
             "console.log(JSON.stringify(JSON.parse(input).map(isIsoUtc)));"],
            input=json.dumps(timestamps), capture_output=True, text=True,
            cwd=REPO_ROOT, timeout=30, check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        for timestamp, edge_accepts in zip(timestamps, json.loads(result.stdout), strict=True):
            with self.subTest(timestamp=timestamp):
                state = {"schema_version": 1, "snapshots": [{"scraped_at": timestamp, "votes": {}}]}
                try:
                    validate_compact_state(state)
                except ValueError:
                    python_accepts = False
                else:
                    python_accepts = True
                self.assertEqual(edge_accepts, python_accepts)

    def test_max_snapshots_matches_eight_hour_window(self):
        self.assertEqual(MAX_SNAPSHOTS, 48)

    def test_append_trims_oldest_observation(self):
        state = {
            "schema_version": STATE_SCHEMA_VERSION,
            "snapshots": [
                {"scraped_at": _timestamp(index), "votes": {"1": index}}
                for index in range(MAX_SNAPSHOTS)
            ],
        }
        current = {"scraped_at": _timestamp(MAX_SNAPSHOTS), "votes": {"1": 999}}
        next_state = append_compact_snapshot(state, current)
        self.assertEqual(len(next_state["snapshots"]), MAX_SNAPSHOTS)
        self.assertEqual(next_state["snapshots"][0]["scraped_at"], _timestamp(1))
        self.assertEqual(next_state["snapshots"][-1], current)

    def test_state_rejects_unknown_schema_instead_of_resetting(self):
        with self.assertRaisesRegex(ValueError, "Unsupported"):
            validate_compact_state({"schema_version": 2, "snapshots": []})

    def test_state_schema_rejects_booleans_but_preserves_numeric_json_one(self):
        for schema in (True, False):
            with self.subTest(schema=schema), self.assertRaisesRegex(ValueError, "Unsupported"):
                validate_compact_state({"schema_version": schema, "snapshots": []})
        for schema in (1, 1.0):
            with self.subTest(schema=schema):
                state = {"schema_version": schema, "snapshots": []}
                self.assertIs(validate_compact_state(state), state)

    def test_timezone_normalization_overflow_is_a_validation_error(self):
        for stamp in ("0001-01-01T00:00:00+01:00", "9999-12-31T23:59:59-01:00"):
            with self.subTest(stamp=stamp), self.assertRaisesRegex(ValueError, "snapshots\\[0\\].scraped_at"):
                validate_compact_state({
                    "schema_version": 1,
                    "snapshots": [{"scraped_at": stamp, "votes": {}}],
                })

    def test_state_rejects_non_chronological_snapshots(self):
        state = {
            "schema_version": STATE_SCHEMA_VERSION,
            "snapshots": [
                {"scraped_at": _timestamp(1), "votes": {}},
                {"scraped_at": _timestamp(0), "votes": {}},
            ],
        }
        with self.assertRaisesRegex(ValueError, "strictly chronological"):
            validate_compact_state(state)

    def test_state_rejects_more_than_bound(self):
        state = {
            "schema_version": STATE_SCHEMA_VERSION,
            "snapshots": [
                {"scraped_at": _timestamp(index), "votes": {}}
                for index in range(MAX_SNAPSHOTS + 1)
            ],
        }
        with self.assertRaisesRegex(ValueError, "exceeds"):
            validate_compact_state(state)

    def test_build_compact_snapshot_keeps_only_votes(self):
        snapshot = build_compact_snapshot(
            _timestamp(0),
            [
                {"thread_id": "123", "votes": 7, "title": "Large display payload"},
                {"thread_id": "456", "votes": -1, "image_url": "https://example.test/image"},
            ],
        )
        self.assertEqual(snapshot, {"scraped_at": _timestamp(0), "votes": {"123": 7, "456": -1}})

    def test_duplicate_thread_ids_are_rejected(self):
        with self.assertRaisesRegex(ValueError, "duplicate"):
            build_compact_snapshot(
                _timestamp(0),
                [{"thread_id": "123", "votes": 1}, {"thread_id": "123", "votes": 2}],
            )

    def test_current_time_must_follow_remote_state(self):
        state = {
            "schema_version": STATE_SCHEMA_VERSION,
            "snapshots": [{"scraped_at": _timestamp(1), "votes": {}}],
        }
        with self.assertRaisesRegex(ValueError, "newer"):
            append_compact_snapshot(state, {"scraped_at": _timestamp(1), "votes": {}})

    def test_publication_context_allows_recovery_state_from_an_older_version(self):
        context = {
            "parent_version": "a" * 64,
            "state_version": "b" * 64,
            "state": {
                "schema_version": STATE_SCHEMA_VERSION,
                "snapshots": [{"scraped_at": _timestamp(0), "votes": {"1": 1}}],
            },
        }
        self.assertIs(validate_publication_context(context), context)

    def test_publication_context_rejects_invalid_cas_version(self):
        context = {
            "parent_version": "not-a-hash",
            "state_version": "b" * 64,
            "state": {
                "schema_version": STATE_SCHEMA_VERSION,
                "snapshots": [{"scraped_at": _timestamp(0), "votes": {}}],
            },
        }
        with self.assertRaisesRegex(ValueError, "parent version"):
            validate_publication_context(context)


if __name__ == "__main__":
    unittest.main()
