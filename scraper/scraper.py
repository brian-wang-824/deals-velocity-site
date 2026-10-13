"""Scrape frontpage deals from slickdeals.net.

Performance notes (see project audit for full context):
  - Post times come only from the Slickdeals frontpage card markup. This keeps
    each scrape to a single frontpage request and avoids per-deal network
    latency.
  - Image downloading has been removed entirely. The static site hotlinks
    thumbnails directly from Slickdeals' CDN instead of mirroring them,
    which removes ~150-300 extra requests per run and avoids relying on
    any persistent local disk (there isn't one in a CI runner or a free
    web dyno).
  - Regexes are precompiled at module scope instead of being recompiled
    (implicitly, via re's internal cache) on every call.
  - lxml is used instead of the pure-Python html.parser for faster parsing
    of the (fairly large) frontpage HTML document.
"""

from __future__ import annotations

import re
import stringprep
import unicodedata
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from ipaddress import IPv4Address, IPv6Address
from math import isfinite
from typing import Optional
from urllib.parse import urljoin, urlsplit

from bs4 import BeautifulSoup, CData, NavigableString

from .momentum import MAX_SAFE_INTEGER

try:
    import httpx
except ImportError:  # pragma: no cover - only hit in envs without httpx installed
    # Pure parsing and date logic below doesn't need httpx at all, so we
    # don't want an import error here to block unit-testing that logic.
    # Anything that actually performs network I/O raises a clear error below
    # if httpx wasn't importable.
    httpx = None

BASE_URL = "https://slickdeals.net/"
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
)
HTTP_TIMEOUT = 30.0

# Precompiled regexes (was re.search(literal, ...) on every call).
_ABS_DATE_RE = re.compile(
    r"([A-Z][a-z]+) (\d{1,2}), (\d{4}) (\d{1,2}):(\d{2})\s*(AM|PM)", re.IGNORECASE
)
_YESTERDAY_RE = re.compile(r"Yesterday\s+(\d{1,2}):(\d{2})\s*(AM|PM)", re.IGNORECASE)
_TODAY_RE = re.compile(r"Today\s+(\d{1,2}):(\d{2})\s*(AM|PM)", re.IGNORECASE)
_DAYS_AGO_RE = re.compile(r"(\d+)\s*days?\s*ago", re.IGNORECASE)
_HOURS_AGO_RE = re.compile(r"(\d+)\s*h(?:\s*(\d+)\s*m)?\s*ago", re.IGNORECASE)
_MINUTES_AGO_RE = re.compile(r"(\d+)\s*m\s*ago", re.IGNORECASE)
_CURRENCY_AMOUNT_RE = re.compile(r"\$\s*(\d[\d,]*(?:\.\d+)?)")
_FREE_PRICE_RE = re.compile(r"\s*free\b", re.IGNORECASE)
_STANDALONE_PRICE_OFFER_RE = re.compile(
    rf"\s*(?:save\s*{_CURRENCY_AMOUNT_RE.pattern}|{_CURRENCY_AMOUNT_RE.pattern}\s*off|"
    r"buy\s*\d+\s*get\s*\d+\s*free)\s*",
    re.IGNORECASE,
)

_MONTHS = {
    "january": 1, "february": 2, "march": 3, "april": 4, "may": 5, "june": 6,
    "july": 7, "august": 8, "september": 9, "october": 10, "november": 11, "december": 12,
    "jan": 1, "feb": 2, "mar": 3, "apr": 4, "jun": 6, "jul": 7, "aug": 8,
    "sep": 9, "oct": 10, "nov": 11, "dec": 12,
}


@dataclass
class Deal:
    thread_id: str
    title: str
    url: str
    store: str
    price: Optional[str]
    original_price: Optional[str]
    votes: int
    comments: int
    views: int
    posted_label: Optional[str]
    posted_time: Optional[datetime]
    posted_time_source: Optional[str]  # 'card'
    found_by: Optional[str]
    is_new: bool
    image_url: Optional[str]
    scraped_at: datetime


def _parse_int(value: Optional[str], default: int = 0) -> Optional[int]:
    """Parse a source count, distinguishing unusable numbers from missing text."""
    if not value:
        return default
    digits = re.sub(r"[^\d]", "", value)
    if not digits:
        return default
    try:
        number = int(digits)
    except ValueError:
        return None
    if number > MAX_SAFE_INTEGER:
        return None
    return -number if value.lstrip().startswith(("-", "\u2212")) else number


def _parse_nonnegative_count(value: Optional[str]) -> int:
    number = _parse_int(value)
    return number if number is not None and number >= 0 else 0


def _parse_price_to_float(price_str: Optional[str]) -> Optional[float]:
    """Convert price text like '$149' or '2 for $0.40' to float."""
    # Currency following a Free label describes qualification or value, not a price.
    if not price_str or _FREE_PRICE_RE.match(price_str):
        return None
    # Standalone savings and quantity offers do not state a purchase amount.
    if _STANDALONE_PRICE_OFFER_RE.fullmatch(price_str):
        return None
    currency_amount = _CURRENCY_AMOUNT_RE.search(price_str)
    # A leading percentage offer cannot identify a monetary purchase price.
    percent_position = price_str.find("%")
    if percent_position >= 0 and (currency_amount is None or percent_position < currency_amount.start()):
        return None
    cleaned = (
        currency_amount.group(1).replace(",", "")
        if currency_amount
        else re.sub(r"[^\d.]", "", price_str)
    )
    try:
        amount = float(cleaned) if cleaned else None
        return amount if amount is not None and isfinite(amount) else None
    except ValueError:
        return None


def _parse_time_to_datetime(time_str: str, reference_date: datetime) -> Optional[datetime]:
    """Parse any Slickdeals time format to a naive UTC datetime.

    Handles absolute dates ("Jun 18, 2026 03:17 AM"), relative dates
    ("Yesterday 07:27 PM", "Today 04:18 AM"), and relative times
    ("2 days ago", "2h ago", "30m ago", "2h 30m ago"). Slickdeals times are already UTC.
    """
    if not time_str:
        return None

    time_str = time_str.strip()
    if time_str.lower() in {"recently posted", "just posted"}:
        return reference_date.replace(tzinfo=None, second=0, microsecond=0)

    abs_match = _ABS_DATE_RE.search(time_str)
    if abs_match:
        month_str, day, year, hour, minute, ampm = abs_match.groups()
        month = _MONTHS.get(month_str.lower())
        if month:
            hour = int(hour)
            if not 1 <= hour <= 12:
                return None
            if ampm.upper() == "PM" and hour != 12:
                hour += 12
            elif ampm.upper() == "AM" and hour == 12:
                hour = 0
            try:
                return datetime(int(year), month, int(day), hour, int(minute), 0)
            except ValueError:
                pass

    yesterday_match = _YESTERDAY_RE.search(time_str)
    if yesterday_match:
        hour, minute, ampm = yesterday_match.groups()
        hour = int(hour)
        if not 1 <= hour <= 12:
            return None
        if ampm.upper() == "PM" and hour != 12:
            hour += 12
        elif ampm.upper() == "AM" and hour == 12:
            hour = 0
        try:
            yesterday = reference_date - timedelta(days=1)
            return datetime(yesterday.year, yesterday.month, yesterday.day, hour, int(minute), 0)
        except (ValueError, OverflowError):
            pass

    today_match = _TODAY_RE.search(time_str)
    if today_match:
        hour, minute, ampm = today_match.groups()
        hour = int(hour)
        if not 1 <= hour <= 12:
            return None
        if ampm.upper() == "PM" and hour != 12:
            hour += 12
        elif ampm.upper() == "AM" and hour == 12:
            hour = 0
        try:
            return reference_date.replace(tzinfo=None, hour=hour, minute=int(minute), second=0, microsecond=0)
        except ValueError:
            pass

    # Partial matches can turn malformed signed or decimal ages into unsigned ages.
    days_match = _DAYS_AGO_RE.fullmatch(time_str)
    if days_match:
        try:
            return (reference_date - timedelta(days=int(days_match.group(1)))).replace(tzinfo=None)
        except (ValueError, OverflowError):
            return None

    hours_match = _HOURS_AGO_RE.fullmatch(time_str)
    minutes_match = _MINUTES_AGO_RE.fullmatch(time_str)
    if hours_match or minutes_match:
        try:
            hours = int(hours_match.group(1)) if hours_match else 0
            minutes = int(hours_match.group(2) or 0) if hours_match else int(minutes_match.group(1))
            return (reference_date - timedelta(hours=hours, minutes=minutes)).replace(tzinfo=None)
        except (ValueError, OverflowError):
            return None

    return None


def _card_text(element) -> str:
    """Collapse whitespace and explicit breaks without separating inline compounds."""
    parts = []
    for descendant in element.descendants:
        if type(descendant) in (NavigableString, CData):
            parts.append(str(descendant))
        elif getattr(descendant, "name", None) == "br":
            parts.append(" ")
    return " ".join("".join(parts).split())


def _parse_posted_time(timestamp_el, scraped_at: datetime) -> Optional[datetime]:
    if not timestamp_el:
        return None
    for time_str in (timestamp_el.get("title"), _card_text(timestamp_el)):
        if time_str:
            parsed_time = _parse_time_to_datetime(time_str, scraped_at)
            if parsed_time is not None:
                return parsed_time
    return None


def _scraped_at_fallback(scraped_at: datetime) -> datetime:
    return scraped_at.replace(tzinfo=None, second=0, microsecond=0)


def _deal_url(href: Optional[str]) -> str:
    if not href or re.search(r"[\x00-\x20\x7f\\]", href):
        return BASE_URL
    try:
        url = urljoin(BASE_URL, href)
        parsed = urlsplit(url)
        if parsed.scheme.lower() not in {"http", "https"} or not parsed.hostname:
            return BASE_URL
        # urllib accepts malformed authorities that the Edge/browser URL parser
        # rejects. Keep one malformed source link from blocking the publication.
        parsed.port  # Raises for a nonnumeric or out-of-range port.
        hostname = parsed.hostname
        if parsed.netloc.rsplit("@", 1)[-1].startswith("["):
            if "%" in hostname:
                return BASE_URL
            IPv6Address(hostname)
        else:
            source_labels = re.split(r"[.\u3002\uff0e\uff61]", hostname)
            labels = [
                label[4:].encode("ascii").decode("punycode") if label.lower().startswith("xn--") else label
                for label in source_labels
            ]
            if any(label and unicodedata.category(label[0]).startswith("M") for label in labels):
                return BASE_URL
            for source_label, label in zip(source_labels, labels):
                is_ace = source_label.lower().startswith("xn--")
                normalized = unicodedata.normalize("NFKC", label)
                # IDNA2003 accepts mapped dots and non-normalized ACE labels
                # that the browser rejects. Use normalization only to validate.
                if any(separator in normalized for separator in ".\u3002\uff0e\uff61"):
                    return BASE_URL
                if is_ace and (
                    normalized != label or label.lower() != label
                    or any(
                        stringprep.in_table_b1(character)
                        # These ignored variation selectors postdate the B1 table.
                        or "\U000e0100" <= character <= "\U000e01ef" or character == "\u180f"
                        for character in label
                    )
                ):
                    return BASE_URL
                directions = [unicodedata.bidirectional(character) for character in normalized]
                # Legacy bidi tables miss newer L characters. Reject mixed labels
                # that fail the publication or browser URL checks.
                if "L" in directions and any(direction in {"R", "AL"} for direction in directions) and (
                    not is_ace or any(stringprep.in_table_d1(character) for character in normalized)
                ):
                    return BASE_URL
                if "AN" in directions:
                    non_mark_directions = [direction for direction in directions if direction != "NSM"]
                    # Unicode source labels must pass Chromium's bidi admission;
                    # shared-admitted ACE labels retain the server's terminal-AN form.
                    if not is_ace and directions[0] not in {"R", "AL"} or (
                        is_ace and directions[0] == "L" and "AN" in non_mark_directions[:-1]
                    ):
                        return BASE_URL
                    last = non_mark_directions[-1]
                    if last not in {"L", "R", "AL", "EN", "AN"} or (
                        directions[0] != "L" and any(direction in {"L", "EN"} for direction in directions)
                    ):
                        return BASE_URL
            unicode_hostname = ".".join(labels)
            if any(unicodedata.category(character).startswith("C") for character in unicode_hostname):
                return BASE_URL
            ascii_hostname = unicode_hostname.encode("idna").decode("ascii")
            if not re.fullmatch(r"[A-Za-z0-9._-]+", ascii_hostname):
                return BASE_URL
            final_label = ascii_hostname.rstrip(".").rsplit(".", 1)[-1]
            if re.fullmatch(r"(?:[0-9]+|0[xX][0-9a-fA-F]*)", final_label):
                IPv4Address(ascii_hostname.rstrip("."))
        # Validate without rewriting: stdlib IDNA would change faß to fass.
        return url
    except (ValueError, UnicodeError):
        return BASE_URL


def parse_deals(html: str, scraped_at: Optional[datetime] = None) -> list[Deal]:
    """Parse unique deals in source order, keeping the first card per thread."""
    scraped_at = scraped_at or datetime.now(timezone.utc)
    soup = BeautifulSoup(html, "lxml")
    deals: list[Deal] = []
    seen_thread_ids: set[str] = set()

    for card in soup.select("div.dealCard[data-threadid], div.dealCardGridV2[data-threadid]"):
        thread_id = card.get("data-threadid")
        if not thread_id:
            continue
        thread_id = str(thread_id)
        if len(thread_id) > 128 or thread_id in seen_thread_ids:
            continue

        title_el = card.select_one("a.dealCard__title, a.dealCardGridV2__title")
        title = _card_text(title_el) if title_el else "Untitled deal"
        href = title_el.get("href") if title_el else None
        url = _deal_url(href)

        store_el = card.select_one(".dealCard__storeLink, .dealCardGridV2__store")
        store = _card_text(store_el) if store_el else ""

        price_el = card.select_one(".dealCard__price, .dealCardGridV2__finalPrice")
        original_el = card.select_one(".dealCard__originalPrice, .dealCardGridV2__listPrice")
        price = _card_text(price_el) if price_el else None
        original_price = _card_text(original_el) if original_el else None

        vote_el = card.select_one(".dealCardSocialControls__voteCount, .dealCardVoting__dealScoreText")
        comment_el = card.select_one(".dealCardSocialControls__commentsCount, .dealCardComments__count")
        votes = _parse_int(vote_el.get_text(strip=True) if vote_el else None)
        if votes is None:
            continue
        comments = _parse_nonnegative_count(comment_el.get_text(strip=True) if comment_el else None)
        views = _parse_nonnegative_count(card.get("viewscount"))

        timestamp_el = card.select_one(".dealCard__timestamp, .dealCardUserInfo__timestamp")
        posted_label = None
        posted_time = _scraped_at_fallback(scraped_at)
        posted_time_source = "card"
        if timestamp_el:
            posted_label = timestamp_el.get("title") or _card_text(timestamp_el)
            posted_time = _parse_posted_time(timestamp_el, scraped_at) or _scraped_at_fallback(scraped_at)
        else:
            posted_label = "frontpage timestamp unavailable"

        user_info = card.select_one(".dealCard__userInfo")
        found_by = user_info.get("title") if user_info else None
        if not found_by:
            user_text = card.select_one(".dealCardUserInfo__text")
            found_by = _card_text(user_text) if user_text else None
        if found_by and found_by.lower().startswith("found by "):
            found_by = found_by[9:]

        is_new = card.select_one(".dealCard__badge--new, .dealCardBadge--new") is not None

        image_el = card.select_one(".dealCard__image, img.dealCardImage__image")
        image_url = image_el.get("src") if image_el else None

        deals.append(
            Deal(
                thread_id=thread_id,
                title=title,
                url=url,
                store=store,
                price=price,
                original_price=original_price,
                votes=votes,
                comments=comments,
                views=views,
                posted_label=posted_label,
                posted_time=posted_time,
                posted_time_source=posted_time_source,
                found_by=found_by,
                is_new=is_new,
                image_url=image_url,
                scraped_at=scraped_at,
            )
        )
        seen_thread_ids.add(thread_id)

    return deals


async def fetch_frontpage_deals(
    client: Optional[httpx.AsyncClient] = None,
    limit: Optional[int] = None,
) -> list[Deal]:
    """Fetch and parse current frontpage deals.

    Args:
        client: Optional httpx client to reuse.
        limit: Optional cap on number of deals returned (mainly for tests).
    """
    if httpx is None:
        raise RuntimeError("httpx is required for network operations. Install it via requirements-scraper.txt.")

    owns_client = client is None
    if owns_client:
        limits = httpx.Limits(max_keepalive_connections=20, max_connections=30)
        client = httpx.AsyncClient(timeout=HTTP_TIMEOUT, follow_redirects=True, limits=limits)

    try:
        response = await client.get(BASE_URL, headers={"User-Agent": USER_AGENT})
        response.raise_for_status()
        scraped_at = datetime.now(timezone.utc)
        deals = parse_deals(response.text, scraped_at=scraped_at)

        if limit is not None:
            deals = deals[:limit]

        return deals
    finally:
        if owns_client:
            await client.aclose()
