"""Optional, revision-addressed cache contracts; never authoritative storage."""

from mp_crm.core.cache.key import CacheKey
from mp_crm.core.cache.metrics import CacheMetrics
from mp_crm.core.cache.shared import SharedCache

__all__ = ["CacheKey", "CacheMetrics", "SharedCache"]
