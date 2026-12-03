"""Bounded namespace conventions with revision isolation."""

import hashlib
import re
from dataclasses import dataclass

_NAMESPACE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}\Z")


def validate_namespace(value: str) -> str:
    if not _NAMESPACE.fullmatch(value):
        message = "Cache namespace must contain 1-64 letters, digits, _ or -"
        raise ValueError(message)
    return value


@dataclass(frozen=True, slots=True)
class CacheKey:
    """Consumer namespace plus authoritative identity and revision.

    A consumer obtains its current revision from the authoritative owner. Changing
    that revision selects a different key; old revisions expire by their own TTL.
    """

    namespace: str
    identity: str
    revision: str

    def __post_init__(self) -> None:
        validate_namespace(self.namespace)
        if not self.identity or not self.revision:
            message = "Cache identity and revision must be explicit and nonempty"
            raise ValueError(message)

    def storage_key(self, deployment: str) -> str:
        validate_namespace(deployment)
        identity = hashlib.sha256(self.identity.encode()).hexdigest()
        revision = hashlib.sha256(self.revision.encode()).hexdigest()
        return f"mp-crm:{deployment}:v1:{self.namespace}:{identity}:{revision}"
