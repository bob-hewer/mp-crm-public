"""Canonical MP CRM versions and their Python package spelling."""

import re

from mp_crm.core.identity.errors import IdentitySchemaError

_NUMBER = r"(?:0|[1-9][0-9]*)"
_VERSION = re.compile(
    rf"({_NUMBER})\.({_NUMBER})\.({_NUMBER})"
    r"(?:(?:-(alpha|beta|rc)\.|(a|b|rc))([1-9][0-9]*))?"
)
_PYTHON_STAGES = {"a": "alpha", "b": "beta", "rc": "rc"}
_STAGE_ORDER = ("alpha", "beta", "rc", "")


def _parse(version: str) -> tuple[str, str, str, str, str]:
    match = _VERSION.fullmatch(version)
    if match is None:
        message = "Invalid MP CRM release version"
        raise IdentitySchemaError(message)
    major, minor, patch, stage, python_stage, iteration = match.groups()
    return (
        major,
        minor,
        patch,
        stage or _PYTHON_STAGES.get(python_stage, ""),
        iteration or "0",
    )


def product_version(version: str) -> str:
    major, minor, patch, stage, iteration = _parse(version)
    suffix = f"-{stage}.{iteration}" if stage else ""
    return f"{major}.{minor}.{patch}{suffix}"


def version_parts(version: str) -> tuple[int, int, int, int, int]:
    major, minor, patch, stage, iteration = _parse(version)
    return int(major), int(minor), int(patch), _STAGE_ORDER.index(stage), int(iteration)
