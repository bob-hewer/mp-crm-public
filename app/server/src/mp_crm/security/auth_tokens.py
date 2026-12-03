"""Opaque random tokens: only digests cross the persistence boundary."""

import hashlib
import re
import secrets

TOKEN_BYTES = 32
_TOKEN = re.compile(r"[A-Za-z0-9_-]{43}\Z")


def create_token() -> str:
    return secrets.token_urlsafe(TOKEN_BYTES)


def valid_token(value: object) -> bool:
    return isinstance(value, str) and _TOKEN.fullmatch(value) is not None


def token_digest(token: str) -> bytes:
    return hashlib.sha256(token.encode("ascii")).digest()


def throttle_digest(kind: str, value: str) -> bytes:
    return hashlib.sha256(f"mp-crm:login:{kind}:{value}".encode()).digest()
