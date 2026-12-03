"""256-bit opaque bearer secrets, one-way SHA-256 digests and recognizable prefix."""

import hashlib
import re
import secrets

_TOKEN = re.compile(r"mp_crm_[A-Za-z0-9_-]{43}\Z")


def create_api_token() -> str:
    return "mp_crm_" + secrets.token_urlsafe(32)


def valid_api_token(value: str | None) -> bool:
    return isinstance(value, str) and _TOKEN.fullmatch(value) is not None


def api_token_digest(value: str) -> bytes:
    return hashlib.sha256(value.encode("ascii")).digest()
