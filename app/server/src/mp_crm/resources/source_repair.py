"""Bounded explicit-source snapshots and byte-preserving type-token restoration.

Publisher locks serialize cooperating writers. The last identity/bytes check
detects outside edits before replacement; it is not a filesystem transaction
against an editor writing concurrently with the final atomic rename.
"""

from __future__ import annotations

import json
import os
import stat
from dataclasses import dataclass
from typing import TYPE_CHECKING, cast
from uuid import uuid4

from mp_crm.core.configuration.json_source import MAX_BUNDLE_BYTES
from mp_crm.records.definitions import parse_definition, read_factory_objects
from mp_crm.records.errors import definition_error, fail_conflict, fail_definition
from mp_crm.records.source_types import field_type_edits, reject_field_type_edits

if TYPE_CHECKING:
    from collections.abc import Iterator, Sequence
    from pathlib import Path

    from mp_crm.records.models import ObjectDefinition
    from mp_crm.records.source_types import FieldTypeEdit

JsonPath = tuple[str | int, ...]
_DECODER = json.JSONDecoder()


def _pairs(items: list[tuple[str, object]]) -> dict[str, object]:
    result: dict[str, object] = {}
    for key, value in items:
        if key in result:
            fail_definition("Metadata source contains duplicate JSON properties")
        result[key] = value
    return result


def _constant(_value: str) -> object:
    fail_definition("Metadata source contains a non-finite JSON value")


def parse_source(raw: bytes, *, limit: int = MAX_BUNDLE_BYTES) -> object:
    if len(raw) > limit:
        fail_definition("Metadata source exceeds the size limit")
    try:
        return cast(
            "object",
            json.loads(
                raw.decode("utf-8"), object_pairs_hook=_pairs, parse_constant=_constant
            ),
        )
    except (UnicodeError, ValueError, RecursionError):
        fail_definition("Metadata source must contain valid UTF-8 JSON")


def _start(text: str, position: int) -> int:
    while position < len(text) and text[position] in " \t\r\n":
        position += 1
    return position


def _children(text: str, position: int) -> Iterator[tuple[str | int, int]]:
    is_object = text[position] == "{"
    if not is_object and text[position] != "[":
        return
    closing = "}" if is_object else "]"
    cursor, index = _start(text, position + 1), 0
    while text[cursor] != closing:
        key: str | int = index
        if is_object:
            raw_key, cursor = _DECODER.raw_decode(text, cursor)
            key = cast("str", raw_key)
            cursor = _start(text, cursor)
            cursor = _start(text, cursor + 1)  # Validated JSON's colon.
        yield key, cursor
        _, cursor = _DECODER.raw_decode(text, cursor)
        cursor = _start(text, cursor)
        if text[cursor] == ",":
            cursor = _start(text, cursor + 1)
        index += 1


def _span(text: str, path: JsonPath, position: int = 0) -> tuple[int, int]:
    position = _start(text, position)
    _, end = _DECODER.raw_decode(text, position)
    if not path:
        return position, end
    part, *remaining = path
    for key, cursor in _children(text, position):
        if key == part:
            return _span(text, tuple(remaining), cursor)
    if part == "type" and not remaining and text[position] == "{":
        return position + 1, position + 1
    error = definition_error("Cannot locate the original metadata type property")
    raise error


def restore_type_tokens(
    raw: bytes, edits: Sequence[FieldTypeEdit], *, bundle: bool = False
) -> bytes:
    text = raw.decode("utf-8")
    replacements: list[tuple[int, int, str]] = []
    for edit in edits:
        prefix: JsonPath = ("entities", edit.document_index) if bundle else ()
        start, end = _span(text, (*prefix, "fields", edit.field_key, "type"))
        replacement = json.dumps(edit.original_type)
        if start == end:
            nonempty = text[_start(text, end)] != "}"
            replacement = '"type":' + replacement + ("," if nonempty else "")
        replacements.append((start, end, replacement))
    for start, end, replacement in sorted(replacements, reverse=True):
        text = text[:start] + replacement + text[end:]
    result = text.encode("utf-8")
    parse_source(result)
    return result


def ordinary_directory(root: Path) -> Path:
    for part in (root, *root.parents):
        if part.is_symlink() or part.is_junction():
            fail_definition("Metadata source must use ordinary directories")
    if not root.is_dir():
        fail_definition("Metadata source directory does not exist")
    return root.resolve(strict=True)


@dataclass(frozen=True, slots=True)
class JsonSourceFile:
    path: Path
    raw: bytes
    identity: tuple[int, int]
    mode: int

    @classmethod
    def read(cls, path: Path) -> JsonSourceFile:
        ordinary_directory(path.parent)
        if path.is_symlink() or path.is_junction():
            fail_definition("Metadata source must be an ordinary file")
        descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
        with os.fdopen(descriptor, "rb") as handle:
            info = os.fstat(handle.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_BUNDLE_BYTES:
                fail_definition("Metadata source is not a bounded ordinary file")
            raw = handle.read(MAX_BUNDLE_BYTES + 1)
        parse_source(raw)
        return cls(path, raw, (info.st_dev, info.st_ino), stat.S_IMODE(info.st_mode))

    def verify(self) -> None:
        current = self.read(self.path)
        if current.identity != self.identity or current.raw != self.raw:
            fail_conflict("Metadata source changed; retry with the current files")

    def replace(self, raw: bytes) -> None:
        parse_source(raw)
        temporary = self.path.parent / (".repair-" + uuid4().hex)
        try:
            descriptor = os.open(
                temporary, os.O_CREAT | os.O_EXCL | os.O_WRONLY, self.mode
            )
            with os.fdopen(descriptor, "wb") as handle:
                handle.write(raw)
                handle.flush()
                os.fsync(handle.fileno())
            self.verify()
            temporary.replace(self.path)
            if os.name != "nt":
                descriptor = os.open(self.path.parent, os.O_RDONLY | os.O_DIRECTORY)
                try:
                    os.fsync(descriptor)
                finally:
                    os.close(descriptor)
        finally:
            if temporary.exists():
                temporary.unlink()


def load_apply_sources(
    source_directory: Path,
    installed: Sequence[ObjectDefinition],
    *,
    protected_root: Path | None = None,
) -> list[ObjectDefinition]:
    """Restore forbidden tokens in explicit CLI files and validate the remainder."""
    root = ordinary_directory(source_directory)
    if (
        protected_root is not None
        and root == protected_root.resolve()
        and (root / "objects").is_dir()
    ):
        factory = read_factory_objects(root)
        reject_field_type_edits(field_type_edits(factory, installed))
        return [parse_definition(document) for document in factory]
    return _load_explicit_files(root, installed, protected_root)


def _load_explicit_files(
    root: Path, installed: Sequence[ObjectDefinition], protected_root: Path | None
) -> list[ObjectDefinition]:
    sources = [JsonSourceFile.read(path) for path in sorted(root.glob("*.json"))]
    if not sources:
        fail_definition("Metadata directory contains no JSON definitions")
    documents = [parse_source(source.raw) for source in sources]
    edits = field_type_edits(documents, installed)
    if edits:
        if protected_root is not None and root.is_relative_to(protected_root.resolve()):
            reject_field_type_edits(edits)
        for source in sources:
            source.verify()
        for index, source in enumerate(sources):
            changes = tuple(edit for edit in edits if edit.document_index == index)
            if changes:
                restored = restore_type_tokens(source.raw, changes)
                source.replace(restored)
                current = JsonSourceFile.read(source.path)
                if current.raw != restored:
                    fail_conflict(
                        "Metadata source changed; retry with the current files"
                    )
                sources[index] = current
                documents[index] = parse_source(restored)
    definitions = [parse_definition(document) for document in documents]
    if len({item.key for item in definitions}) != len(definitions):
        fail_definition("Metadata directory contains duplicate object keys")
    for source in sources:
        source.verify()
    return definitions
