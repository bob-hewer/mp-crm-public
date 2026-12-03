"""Opaque scheduling hints; transport authorization remains authoritative."""

import hashlib
from urllib.parse import urlsplit

from mp_crm.core.auth.origin import normalized_origin


def recipient_key(url: object) -> str | None:
    if not isinstance(url, str):
        return None
    try:
        parsed = urlsplit(url)
        origin = normalized_origin(f"{parsed.scheme}://{parsed.netloc}")
    except ValueError:
        return None
    return hashlib.sha256(origin.encode()).hexdigest()
