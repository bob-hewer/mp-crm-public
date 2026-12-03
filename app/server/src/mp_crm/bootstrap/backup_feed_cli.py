"""Convert historical feed field UUIDs offline using a source registry snapshot."""

import argparse
import json
import os
import sys
from collections.abc import Sequence
from pathlib import Path
from tempfile import NamedTemporaryFile

from mp_crm.core.configuration.backup_archive import (
    InvalidBackupError,
    archive_uuid,
    decode_archive_with_identities,
    encode_archive,
)
from mp_crm.core.configuration.backup_feed import (
    normalize_feed_fields,
    qualified_feed_field,
)
from mp_crm.core.configuration.backup_resources import pack_json
from mp_crm.core.contracts.value_shapes import is_string_object


def _unique_pairs(pairs: list[tuple[str, object]]) -> dict[str, object]:
    result = dict(pairs)
    if len(result) != len(pairs):
        msg = "Duplicate JSON object key"
        raise InvalidBackupError(msg)
    return result


def _registry(payload: bytes) -> dict[str, str]:
    value: object = json.loads(payload, object_pairs_hook=_unique_pairs)
    if not is_string_object(value):
        msg = "Expected a JSON object mapping source field UUIDs to Object.field"
        raise InvalidBackupError(msg)
    fields: dict[str, str] = {}
    for key, address in value.items():
        if (
            archive_uuid(key) is None
            or not isinstance(address, str)
            or not qualified_feed_field(address)
        ):
            msg = "Registry entries require a canonical UUID and Object.field"
            raise InvalidBackupError(msg)
        fields[key] = address
    if len(set(fields.values())) != len(fields):
        msg = "Multiple source field UUIDs refer to the same qualified field"
        raise InvalidBackupError(msg)
    return fields


def convert_feed_archive(source: Path, registry: Path, destination: Path) -> int:
    fields = _registry(registry.read_bytes())
    original = source.read_bytes()
    sections, hints = decode_archive_with_identities(original)
    converted = 0
    if "collaboration" in sections:
        value: object = json.loads(
            sections["collaboration"], object_pairs_hook=_unique_pairs
        )
        if not is_string_object(value):
            msg = "Invalid collaboration section"
            raise InvalidBackupError(msg)
        rows: dict[str, dict[str, object]] = {}
        for key, row in value.items():
            if not is_string_object(row):
                msg = "Invalid collaboration row"
                raise InvalidBackupError(msg)
            rows[key] = row
        converted = normalize_feed_fields(rows, fields, require_evidence=True)
        if converted:
            sections["collaboration"] = pack_json(rows)
            original = encode_archive(sections, identity_hints=hints)
    # Linking the completed sibling is atomic and refuses an existing output,
    # even if another conversion creates it while this process is running.
    with NamedTemporaryFile(dir=destination.parent, delete_on_close=False) as pending:
        pending.write(original)
        pending.close()
        os.link(pending.name, destination)
    return converted


def main(argv: Sequence[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("source_registry", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args(argv)
    try:
        count = convert_feed_archive(args.archive, args.source_registry, args.output)
    except (InvalidBackupError, OSError, ValueError, RecursionError) as exc:
        parser.exit(1, f"Conversion failed: {exc}\n")
    sys.stdout.write(f"Converted {count} feed field reference(s).\n")


if __name__ == "__main__":
    main()
