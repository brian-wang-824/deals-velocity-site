"""Retain clock precision after the caller validates and normalizes a timestamp."""

from datetime import datetime, timezone
import re


_UTC_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)
_CLOCK_FRACTION = re.compile(r"[Tt ]\d{2}(?::?\d{2}){0,2}[.,](\d+)(?=Z|[+-]|$)")


def utc_timestamp_nanoseconds(value: str, parsed_utc: datetime) -> int:
    """Add the raw clock's submicrosecond digits to an already parsed UTC time.

    Calendar, timezone and naive-value policy belong to the caller's parser.
    The clock matcher excludes fractional timezone offsets, whose interpretation
    remains the existing ``datetime.fromisoformat`` behavior.
    """
    delta = parsed_utc - _UTC_EPOCH
    nanoseconds = ((delta.days * 86400 + delta.seconds) * 1_000_000 + delta.microseconds) * 1000
    fraction = _CLOCK_FRACTION.search(value)
    if fraction is not None:
        nanoseconds += int(fraction[1].ljust(9, "0")[6:9])
    return nanoseconds
