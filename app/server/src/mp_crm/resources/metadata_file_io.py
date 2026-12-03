"""Ordinary files, atomic replacement and durability for metadata state."""

import hashlib
import json
import os
import stat
from pathlib import Path
from uuid import uuid4

from mp_crm.core.configuration.errors import (
    ConfigurationInvalidError,
    ConfigurationUnavailableError,
)
from mp_crm.core.configuration.json_source import MAX_BUNDLE_BYTES, canonical
from mp_crm.presentation.layouts import CARD_KINDS, MAX_CARD_LAYOUT_BYTES

_UNCHECKED = object()


def resource_limit(path: Path) -> int:
    if path.parent.name == "layouts" and path.stem in CARD_KINDS:
        # Card validation budgets compact JSON. Disk includes indentation and
        # the entity/kind envelope.
        return MAX_CARD_LAYOUT_BYTES * 8
    return MAX_BUNDLE_BYTES


def sync_directory(directory: Path) -> None:
    if os.name != "nt":
        descriptor = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(descriptor)
        finally:
            os.close(descriptor)


def _checked(path: Path) -> None:
    if any(p.is_symlink() or p.is_junction() for p in (path, *path.parents)):
        raise ConfigurationUnavailableError


def read_bytes(path: Path, *, resource: Path | None = None) -> bytes | None:
    _checked(path)
    try:
        info = path.stat()
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(info.st_mode):
        raise ConfigurationUnavailableError
    with os.fdopen(
        os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)), "rb"
    ) as file:
        if resource is None:
            return file.read()
        raw = file.read(resource_limit(resource) + 1)
        if len(raw) > resource_limit(resource):
            message = f"{resource.as_posix()}: metadata resource exceeds the size limit"
            raise ConfigurationInvalidError(message)
        return raw


def write_bytes(
    path: Path, raw: bytes | None, *, expected: object = _UNCHECKED
) -> bool:
    """Check editor-owned bytes immediately before replacing a prepared file."""
    _checked(path)
    if raw is None:
        if expected is not _UNCHECKED and read_bytes(path) != expected:
            return False
        if path.exists():
            path.unlink()
            sync_directory(path.parent)
        return True
    missing = [part for part in path.parents if not part.exists()]
    for part in reversed(missing):
        part.mkdir()
        sync_directory(part.parent)
    temporary = path.with_name(".write-" + uuid4().hex)
    try:
        with os.fdopen(
            os.open(temporary, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "wb"
        ) as file:
            file.write(raw)
            file.flush()
            os.fsync(file.fileno())
        if expected is not _UNCHECKED and read_bytes(path) != expected:
            return False
        temporary.replace(path)
        sync_directory(path.parent)
    finally:
        temporary.unlink(missing_ok=True)
    return True


def encode_json(value: object) -> bytes:
    return (
        json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False, sort_keys=True)
        + "\n"
    ).encode()


def encode_resource(path: Path, value: object) -> bytes:
    try:
        canonical(value, aggregate=resource_limit(path) > MAX_BUNDLE_BYTES)
    except ConfigurationInvalidError as exc:
        message = f"{path.as_posix()}: {exc}"
        raise ConfigurationInvalidError(message) from exc
    raw = encode_json(value)
    if len(raw) > resource_limit(path):
        message = (
            f"{path.as_posix()}: formatted metadata resource exceeds the size limit"
        )
        raise ConfigurationInvalidError(message)
    return raw


def fingerprint(raw: bytes | None) -> str | None:
    return hashlib.sha256(raw).hexdigest() if raw is not None else None


def resource_path(name: str) -> Path:
    path = Path(name)
    if path.is_absolute() or path.drive or ".." in path.parts or path.suffix != ".json":
        raise ConfigurationUnavailableError
    return path
