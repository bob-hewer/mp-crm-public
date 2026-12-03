"""Copied lookup state is independent of the copied value, including null."""

from dataclasses import dataclass


@dataclass(frozen=True, slots=True)
class LookupState:
    mode: str
    path: str
    fingerprint: str
    copied: bool
