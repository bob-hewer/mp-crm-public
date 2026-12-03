"""Portable field identities and typed historical values in record feed entries."""

import hashlib
import re
from collections.abc import Iterator, Mapping
from typing import cast

from mp_crm.core.configuration.backup_archive import InvalidBackupError, archive_uuid
from mp_crm.core.configuration.backup_rich_text import (
    project_rich_text,
    rich_references,
)
from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.presentation.parsing import FIELD_KEY, OBJECT_KEY

type Row = dict[str, object]


def changes_in(row: Row) -> Iterator[tuple[str, Row]]:
    if not is_string_object(changes := row.get("changes")):
        msg = "Invalid archived feed changes"
        raise InvalidBackupError(msg)
    for field, change in changes.items():
        if not is_string_object(change) or not isinstance(change.get("fieldId"), str):
            msg = "Invalid archived feed field identity"
            raise InvalidBackupError(msg)
        yield field, change


def retired_field(value: str) -> bool:
    return re.fullmatch(r"retired:[0-9a-f]{64}", value) is not None


def export_feed_fields(row: Row, fields: Mapping[str, str]) -> None:
    for key, change in changes_in(row):
        identity = str(change["fieldId"])
        if fields.get(identity) == f"{row['object_id']}.{key}":
            change["fieldId"] = fields[identity]
        elif not retired_field(identity):
            # A removed or replaced field's history must never become visible
            # through a newly created field with the same logical key.
            change["fieldId"] = (
                "retired:" + hashlib.sha256(identity.encode()).hexdigest()
            )


def qualified_feed_field(value: str) -> bool:
    owner, _, key = value.partition(".")
    return bool(OBJECT_KEY.fullmatch(owner) and FIELD_KEY.fullmatch(key))


def normalize_feed_fields(
    rows: Mapping[str, Row],
    fields: Mapping[str, str],
    *,
    require_evidence: bool = False,
) -> int:
    """Resolve physical field IDs only when a registry confirms their owner and key."""
    converted = 0
    for token, row in rows.items():
        if not token.startswith("mp_record_feed/"):
            continue
        for key, change in changes_in(row):
            identity = str(change["fieldId"])
            qualified = f"{row.get('object_id')}.{key}"
            if fields.get(identity) == qualified:
                change["fieldId"] = qualified
                converted += 1
            elif require_evidence:
                _require_portable_field(identity, qualified, fields)
    return converted


def _require_portable_field(
    identity: str, qualified: str, fields: Mapping[str, str]
) -> None:
    if qualified_feed_field(qualified):
        if identity == qualified or retired_field(identity):
            return
        if archive_uuid(identity):
            if identity not in fields:
                msg = f"Source registry has no entry for {identity} in {qualified}"
            else:
                msg = (
                    f"Source registry maps {identity} to {fields[identity]}; "
                    f"history requires {qualified}"
                )
            raise InvalidBackupError(msg)
    msg = "Invalid or conflicting archived feed field identity"
    raise InvalidBackupError(msg)


def restore_feed_fields(row: Row, fields: Mapping[str, str]) -> None:
    for key, change in changes_in(row):
        identity = str(change["fieldId"])
        if retired_field(identity):
            continue
        target = fields.get(f"{row['object_id']}.{key}")
        if target is None or identity not in {f"{row['object_id']}.{key}", target}:
            msg = "Missing portable feed field identity"
            raise InvalidBackupError(msg)
        change["fieldId"] = target


def _project_value(value: object, records: Mapping[str, str]) -> object:
    if is_object_array(value):
        return [_project_value(entry, records) for entry in value]
    if (
        is_string_object(value)
        and isinstance(value.get("objectKey"), str)
        and isinstance(identity := value.get("id"), str)
    ):
        return value | {"id": records.get(identity, identity)}
    return value


def project_feed_records(row: Row, records: Mapping[str, str]) -> Row:
    changes: Row = {}
    for key, change in changes_in(row):
        kind = change.get("fieldType")
        values: Row = {}
        for side in ("before", "after"):
            if side not in change:
                continue
            if kind == "rich_text":
                values[side] = project_rich_text(
                    change[side], lambda _, ref: records.get(ref, ref)
                )
            elif kind in ("relation", "relation_many"):
                values[side] = _project_value(change[side], records)
        changes[key] = change | values
    return row | {"changes": changes}


def feed_record_refs(row: Row) -> Iterator[tuple[str, str, str]]:
    for field, change in changes_in(row):
        if change.get("fieldType") == "rich_text":
            for side in ("before", "after"):
                for owner, target in rich_references(change.get(side)):
                    yield f"changes.{field}.{side}", target, owner
        if change.get("fieldType") not in ("relation", "relation_many"):
            continue
        for side in ("before", "after"):
            value = change.get(side)
            for item in (
                cast("list[object]", value) if isinstance(value, list) else [value]
            ):
                if (
                    is_string_object(item)
                    and isinstance(owner := item.get("objectKey"), str)
                    and isinstance(target := item.get("id"), str)
                ):
                    yield f"changes.{field}.{side}", target, owner
