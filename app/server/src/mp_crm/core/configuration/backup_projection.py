"""Resolve known seed identities and project record fields at the archive boundary."""

import json
from collections.abc import Iterator
from typing import NamedTuple, cast

from mp_crm.core.configuration.backup_archive import (
    BackupDependencyError,
    InvalidBackupError,
    dependency_issue,
)
from mp_crm.core.configuration.backup_feed import project_feed_records
from mp_crm.core.configuration.backup_resources import pack_json
from mp_crm.core.configuration.backup_rich_text import project_rich_text
from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object

Row = dict[str, object]


class DocumentRecordReference(NamedTuple):
    field: str
    source: str
    destination: str
    object_key: str | None


class DocumentResourceReference(NamedTuple):
    field: str
    table: str
    destination: str
    object_key: str | None


type DocumentReference = DocumentRecordReference | DocumentResourceReference


# Only these slots belong to the record registry. Authored workflow IDs,
# collaboration event IDs and board graph IDs belong to separate namespaces.
# A "$column" target is the portable object key carried by the same row.
_RECORD_COLUMNS: dict[str, dict[str, str]] = {
    "auth_credential": {"user_id": "User"},
    "access_group_member": {"source_id": "Group", "target_id": "User"},
    "access_group_role": {"source_id": "Group", "target_id": "Role"},
    "access_user_role": {"source_id": "User", "target_id": "Role"},
    "access_role_permission": {"role_id": "Role"},
    "mp_user_preference": {"user_id": "User"},
    "mp_filter_preset": {"owner_id": "User"},
    "mp_filter_favorite": {"user_id": "User"},
    "mp_kanban_position": {"record_id": "$object_id"},
    "mp_record_favorite": {"recipient": "User", "record_id": "$object_id"},
    "mp_attachment": {"author_id": "User", "record_id": "$object_id"},
    "mp_record_comment": {"author_id": "User", "record_id": "$object_id"},
    "mp_record_expression_state": {"record_id": "$field_id"},
    "mp_record_feed": {"author_id": "User", "record_id": "$object_id"},
    "mp_pipeline_history": {"actor_id": "User", "record_id": "$object_key"},
    "mp_task_board_list": {"record_owner": "TaskList"},
    "mp_task_list_location": {"task_id": "Task"},
    "mp_crm_task_root": {"record_id": "$object_key", "task_id": "Task"},
    "mp_task_workspace_order": {"task_id": "Task"},
    "mp_task_assignment_seen": {"task_id": "Task", "assignee": "User"},
    "mp_task_reminder": {"task_id": "Task", "recipient": "User"},
    "mp_task_repeat_occurrence": {"task_id": "Task", "actor_id": "User"},
    "mp_user_notification": {"recipient": "User"},
    "mp_board_booking_session": {"task_id": "Task", "booking_id": "Booking"},
}

# Only primary-key positions that point into the record namespace are rewritten.
_FEED_DELIVERY_PARTS = 3
_EXPRESSION_WITNESS_PARTS = 3
_EXPRESSION_EDGE_PARTS = 4
_RECORD_KEY_SLOTS = {
    "auth_credential": (0,),
    "access_group_member": (0, 1),
    "access_group_role": (0, 1),
    "access_user_role": (0, 1),
    "access_role_permission": (0,),
    "mp_user_preference": (0,),
    "mp_filter_favorite": (1,),
    "mp_kanban_position": (2,),
    "mp_record_favorite": (0, 2),
    "mp_record_expression_state": (0,),
    "mp_crm_task_root": (0,),
    "mp_task_list_location": (0,),
    "mp_task_workspace_order": (0,),
    "mp_task_assignment_seen": (0, 1),
    "mp_task_reminder": (0, 1),
    "mp_board_booking_session": (0,),
}
_ACCESS_BINDINGS = frozenset(
    {"access_group_member", "access_group_role", "access_user_role"}
)


def supplemental_record_references(
    table: str, row: Row
) -> Iterator[tuple[str, str, str | None]]:
    for column, target in _RECORD_COLUMNS.get(table, {}).items():
        if isinstance(identity := row.get(column), str):
            expected = row.get(target[1:]) if target.startswith("$") else target
            if table == "mp_record_expression_state" and isinstance(expected, str):
                expected = expected.partition(".")[0]
            yield column, identity, expected if isinstance(expected, str) else None
    if table == "mp_task_board_list" and is_object_array(
        resources := row.get("resource_ids")
    ):
        for index, value in enumerate(resources):
            if isinstance(value, str):
                yield f"resource_ids.{index}", value, None
    if table == "mp_user_notification" and is_string_object(
        payload := row.get("payload")
    ):
        for key, target in (("taskId", "Task"), ("recordId", payload.get("objectKey"))):
            if isinstance(value := payload.get(key), str):
                yield (
                    f"payload.{key}",
                    value,
                    target if isinstance(target, str) else None,
                )


def validate_records(rows: dict[str, Row]) -> None:
    for key, row in rows.items():
        identity, values, relations = (
            row.get("identity"),
            row.get("values"),
            row.get("relations"),
        )
        if (
            not is_string_object(identity)
            or identity.get("id") != key
            or not is_string_object(values)
            or values.get("record_id") != key
            or not is_string_object(relations)
        ):
            msg = "Invalid backup record"
            raise InvalidBackupError(msg)
        for edges in relations.values():
            if not is_object_array(edges) or not all(
                is_string_object(edge)
                and edge.get("source_id") == key
                and isinstance(edge.get("target_id"), str)
                for edge in edges
            ):
                msg = "Invalid backup relation source or target"
                raise InvalidBackupError(msg)


def relation_dependencies(rows: dict[str, Row], schema: Row) -> list[str]:
    dependencies: set[str] = set()
    specs = cast("dict[str, Row]", schema.get("relations", {}))
    for row in rows.values():
        for key, edges in cast("dict[str, list[Row]]", row["relations"]).items():
            for edge in edges:
                target = edge.get("target_object_id") or specs.get(key, {}).get(
                    "target"
                )
                if isinstance(target, str):
                    dependencies.add("records:" + target)
    return sorted(dependencies)


def archived_human_administrators(users: dict[str, Row]) -> set[str]:
    for row in users.values():
        values = cast("Row", row["values"])
        # PostgreSQL also casts strings like "yes" into true. Accept only the
        # JSON boolean used by the account contract before excluding admins.
        if not isinstance(values.get("isSystemAdministrator"), bool):
            msg = "Archived administrator flag must be a boolean"
            raise InvalidBackupError(msg)
    return {
        identity
        for identity, record in users.items()
        if (values := cast("Row", record["values"])).get("isSystemAdministrator")
        is True
        and values.get("accountType") in (None, "human")
    }


def system_role_mapping(
    incoming: dict[str, Row], installed: dict[str, Row]
) -> dict[str, str]:
    def value(record: Row) -> object:
        return cast("Row", record["values"]).get("systemKey")

    existing = {
        value(record): key for key, record in installed.items() if value(record)
    }
    return {
        key: existing[value(record)]
        for key, record in incoming.items()
        if value(record) in existing
    }


def _map_columns(row: Row, columns: tuple[str, ...], aliases: dict[str, str]) -> Row:
    return row | {
        key: aliases[value]
        for key in columns
        if isinstance(value := row.get(key), str) and value in aliases
    }


def _project_contribution(table: str, row: Row, aliases: dict[str, str]) -> Row:
    if table == "mp_record_feed":
        return project_feed_records(row, aliases)
    if table == "mp_record_comment" and "body" in row:
        return row | {
            "body": project_rich_text(row["body"], lambda _, ref: aliases.get(ref, ref))
        }
    if table == "mp_record_expression_state" and is_string_object(
        state := row.get("state")
    ):
        return row | {"state": _project_expression_state(state, aliases)}
    return dict(row)


def _project_expression_state(state: Row, aliases: dict[str, str]) -> Row:
    def remap(item: Row) -> Row:
        witnesses = item.get("witnesses")
        if not is_object_array(witnesses):
            return item
        return item | {
            "witnesses": [
                [witness[0], aliases.get(witness[1], witness[1]), witness[2]]
                if is_object_array(witness)
                and len(witness) == _EXPRESSION_WITNESS_PARTS
                and isinstance(witness[1], str)
                else witness
                for witness in witnesses
            ]
        }

    copies = state.get("copies")
    projected = remap(state)
    if is_string_object(copies):
        projected["copies"] = {
            key: _project_expression_edges(remap(copy), aliases)
            if is_string_object(copy)
            else copy
            for key, copy in copies.items()
        }
    return projected


def _project_expression_edges(copy: Row, aliases: dict[str, str]) -> Row:
    edges = copy.get("edges")
    if not is_object_array(edges):
        return copy
    result: list[tuple[str, str, str, list[str]]] = []
    for edge in edges:
        if not is_object_array(edge) or len(edge) != _EXPRESSION_EDGE_PARTS:
            return copy
        owner, record, field, targets = edge
        if not (
            isinstance(owner, str)
            and isinstance(record, str)
            and isinstance(field, str)
            and is_object_array(targets)
        ):
            return copy
        if not all(isinstance(target, str) for target in targets):
            return copy
        result.append(
            (
                owner,
                aliases.get(record, record),
                field,
                sorted(aliases.get(str(target), str(target)) for target in targets),
            )
        )
    return copy | {"edges": sorted(result)}


def _project_extra(
    table: str, raw: str, row: Row, aliases: dict[str, str]
) -> tuple[str, Row]:
    projected = _project_contribution(table, row, aliases)
    for field, value, _ in supplemental_record_references(table, row):
        if value not in aliases:
            continue
        if field.startswith("resource_ids."):
            if projected["resource_ids"] is row["resource_ids"]:
                projected["resource_ids"] = list(cast("list[str]", row["resource_ids"]))
            cast("list[str]", projected["resource_ids"])[int(field.split(".")[1])] = (
                aliases[value]
            )
        elif field.startswith("payload."):
            projected["payload"] = cast("Row", projected["payload"]) | {
                field.split(".")[1]: aliases[value]
            }
        else:
            projected[field] = aliases[value]
    if table == "mp_user_notification" and row.get("kind") == "record_feed":
        projected["delivery_key"] = _feed_delivery_key(row, aliases)
    slots = _RECORD_KEY_SLOTS.get(table, ())
    if table == "mp_task_board_list" and row.get("record_owner") is not None:
        projected = _map_columns(projected, ("list_id",), aliases)
        slots = (0,)
    return _mapped_key(table, raw, slots, aliases), projected


def _feed_delivery_key(row: Row, aliases: dict[str, str]) -> object:
    # Feed debounce addresses the record and author using this prefix.
    # The final component identifies the authored notification.
    key = row.get("delivery_key")
    if isinstance(key, str):
        parts = key.split(":")
        if len(parts) == _FEED_DELIVERY_PARTS and parts[-1] == row.get("id"):
            record, author, notification = parts
            return ":".join(
                (aliases.get(record, record), aliases.get(author, author), notification)
            )
    return key


def _mapped_key(
    table: str, raw: str, slots: tuple[int, ...], aliases: dict[str, str]
) -> str:
    msg = "Invalid backup supplemental row key"
    try:
        parts = json.loads(raw)
    except (ValueError, RecursionError) as exc:
        raise InvalidBackupError(msg) from exc
    if not is_object_array(parts) or any(index >= len(parts) for index in slots):
        raise InvalidBackupError(msg)
    for index in slots:
        if isinstance(value := parts[index], str):
            parts[index] = aliases.get(value, value)
    return table + "/" + pack_json(parts).decode()


def mapped_rows(
    rows: dict[str, Row],
    section: str,
    mapping: dict[str, str],
    *,
    discovery: bool = False,
) -> dict[str, Row]:
    if not mapping or section == "counters":
        return rows
    result: dict[str, Row] = {}
    for key, row in rows.items():
        table, _, raw = key.partition("/")
        if section.startswith("records:"):
            token = mapping.get(key, key)
            relations = cast("dict[str, list[Row]]", row["relations"])
            mapped: Row = {
                "identity": _map_columns(
                    cast("Row", row["identity"]),
                    ("id", "created_by_user_id", "updated_by_user_id"),
                    mapping,
                ),
                "values": cast("Row", row["values"]) | {"record_id": token},
                "relations": {
                    name: [
                        _map_columns(edge, ("source_id", "target_id"), mapping)
                        for edge in edges
                    ]
                    for name, edges in relations.items()
                },
            }
            _coalesce_mapped_edges(row, mapped)
        else:
            token, mapped = _project_extra(table, raw, row, mapping)
        if token in result:
            if table in _ACCESS_BINDINGS and mapped == result[token]:
                continue
            if table == "auth_credential":
                if mapped.get("password_hash") == result[token].get("password_hash"):
                    continue
                if discovery:
                    # Credential selection is opt-in. The other sections can
                    # still be discovered without choosing an arbitrary hash.
                    return {}
                raise BackupDependencyError(
                    [
                        dependency_issue(
                            section=section,
                            entity=table,
                            identity=mapped.get("user_id"),
                            field="user_id",
                            reference=mapped.get("user_id"),
                            expected="account",
                            reason="conflictingCredentials",
                        )
                    ]
                )
            msg = "Duplicate archive identity after resolving installation accounts"
            raise InvalidBackupError(msg)
        result[token] = mapped
    return result


def _coalesce_mapped_edges(original: Row, mapped: Row) -> None:
    original_links = cast("dict[str, list[Row]]", original["relations"])
    mapped_links = cast("dict[str, list[Row]]", mapped["relations"])
    for relation, edges in mapped_links.items():
        seen: dict[tuple[object, object], tuple[object, Row]] = {}
        retained: list[Row] = []
        for before, after in zip(original_links[relation], edges, strict=True):
            target = after["target_id"], after.get("target_object_id")
            source = before["target_id"]
            if previous := seen.get(target):
                if previous == (source, after):
                    msg = "Duplicate relation target in archive"
                    raise InvalidBackupError(msg)
                if previous[1] != after:
                    msg = "Conflicting relation data after resolving archive accounts"
                    raise InvalidBackupError(msg)
                continue
            seen[target] = source, after
            retained.append(after)
        mapped_links[relation] = retained


def choose_fields(
    record: Row, current: Row | None, selected: set[str], fields: dict[str, Row]
) -> Row:
    result = dict(record)
    values = dict(cast("Row", record["values"]))
    previous = cast("Row", current.get("values", {})) if current else {}
    for key in values.keys() - selected - {"record_id"}:
        previous_value = (
            previous.get(key) if current else fields.get(key, {}).get("default")
        )
        values[key] = previous_value
    result["values"] = values
    links = cast("dict[str, object]", record["relations"])
    previous_links = (
        cast("dict[str, object]", current.get("relations", {})) if current else {}
    )
    result["relations"] = {
        **{k: v for k, v in previous_links.items() if k not in selected},
        **{k: v for k, v in links.items() if k in selected},
    }
    return result
