"""Resolve known seed identities and project record fields at the archive boundary."""

import json
from typing import cast

from mp_crm.core.configuration.backup_archive import InvalidBackupError
from mp_crm.core.configuration.backup_resources import pack_json
from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object

Row = dict[str, object]
_SUPPLEMENTAL_OWNER_COLUMNS = {
    "mp_task_assignment_seen": "assignee",
    "mp_task_board_list": "record_owner",
}
_ACCESS_BINDINGS = frozenset(
    {"access_group_member", "access_group_role", "access_user_role"}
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


def remap_refs(value: object, mapping: dict[str, str]) -> object:
    if is_string_object(value):
        return {
            key: (
                mapping.get(item, item)
                if isinstance(item, str)
                and (key.endswith("_id") or key in {"id", "recipient"})
                else remap_refs(item, mapping)
            )
            for key, item in value.items()
        }
    if is_object_array(value):
        return [remap_refs(item, mapping) for item in value]
    return value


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
            mapped = {
                "identity": remap_refs(row["identity"], mapping),
                "values": cast("Row", row["values"]) | {"record_id": token},
                "relations": remap_refs(row["relations"], mapping),
            }
            _coalesce_mapped_edges(row, mapped)
        else:
            mapped = cast("Row", remap_refs(row, mapping))
            values = json.loads(raw)
            token = (
                table
                + "/"
                + pack_json([mapping.get(item, item) for item in values]).decode()
            )
            owner = _SUPPLEMENTAL_OWNER_COLUMNS.get(table)
            if owner is not None and isinstance(value := row.get(owner), str):
                mapped[owner] = mapping.get(value, value)
            _project_supplemental_refs(table, row, mapped, mapping)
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
                msg = "Different password hashes map to one destination account"
                raise InvalidBackupError(msg)
            msg = "Duplicate archive identity after resolving installation accounts"
            raise InvalidBackupError(msg)
        result[token] = mapped
    return result


def _project_supplemental_refs(
    table: str, original: Row, projected: Row, mapping: dict[str, str]
) -> None:
    if table == "mp_record_comment" and isinstance(
        reply := original.get("reply_to"), str
    ):
        projected["reply_to"] = mapping.get(reply, reply)
    column = {
        "mp_task_board_list": "resource_ids",
        "mp_record_comment": "attachments",
    }.get(table)
    if column and isinstance(values := original.get(column), list):
        projected[column] = [
            mapping.get(value, value) if isinstance(value, str) else value
            for value in cast("list[object]", values)
        ]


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
