"""Low-cardinality process counters, without keys, payloads or credentials."""

from dataclasses import dataclass


@dataclass(frozen=True, slots=True)
class CacheMetrics:
    hits: int
    misses: int
    errors: int
