"""Resolve installation-local CRM task owner identities in older archives."""

from collections.abc import Mapping
from dataclasses import dataclass
from uuid import UUID

from mp_crm.core.configuration.backup_archive import InvalidBackupError
from mp_crm.core.configuration.backup_projection import Row
from mp_crm.core.configuration.backup_resources import pack_json

TASK_SECTIONS = frozenset({"settings", "collaboration"})


def _uuid(value: object) -> str | None:
    if isinstance(value, str):
        try:
            if value == str(UUID(value)):
                return value
        except ValueError:
            pass
    return None


def _list_token(owner: object) -> str:
    return f"mp_task_board_list/{pack_json([owner]).decode()}"


def _normalize_row(
    token: str, row: Row, resolved: Mapping[str, str]
) -> tuple[str, Row]:
    table = token.partition("/")[0]
    if table == "mp_task_board_list":
        owner = row.get("crm_owner")
        if owner is None:
            return token, row
        if owner != row.get("list_id") or token != _list_token(owner):
            msg = "CRM task board list does not match its owner"
            raise InvalidBackupError(msg)
        if isinstance(owner, str) and owner in resolved:
            key = resolved[owner]
            return _list_token(key), row | {"list_id": key, "crm_owner": key}
    elif table in {"mp_task_board", "mp_task_list_location"}:
        column = "list_id" if table == "mp_task_board" else "crm_id"
        source = row.get(column)
        if isinstance(source, str) and source in resolved:
            return token, row | {column: resolved[source]}
    return token, row


@dataclass(frozen=True)
class ArchiveTaskOwners:
    resolved: dict[str, str]

    def normalize(self, rows: dict[str, Row]) -> dict[str, Row]:
        normalized: dict[str, Row] = {}
        for token, row in rows.items():
            identity, incoming = _normalize_row(token, row, self.resolved)
            if identity in normalized:
                msg = "Duplicate task settings after resolving archive owners"
                raise InvalidBackupError(msg)
            normalized[identity] = incoming
        return normalized


def _root_owner_refs(collaboration: Mapping[str, Row]) -> dict[str, str]:
    # A CRM root task belongs to its owning record. Ordinary task contexts
    # can point to several objects and are independent of explicit placement.
    refs: dict[str, str] = {}
    for token, root in collaboration.items():
        if not token.startswith("mp_crm_task_root/"):
            continue
        task = _uuid(root.get("task_id"))
        record = _uuid(root.get("record_id"))
        key = root.get("object_key")
        if not task or not record or not isinstance(key, str):
            continue
        if token != f"mp_crm_task_root/{pack_json([record]).decode()}":
            continue
        location = collaboration.get(
            f"mp_task_list_location/{pack_json([task]).decode()}"
        )
        if (
            not location
            or location.get("kind") != "crm"
            or location.get("task_id") != task
        ):
            continue
        if (source := _uuid(location.get("crm_id"))) and refs.setdefault(
            source, key
        ) != key:
            msg = "Archive contains conflicting CRM task owner references"
            raise InvalidBackupError(msg)
    return refs


def resolve_task_owners(
    archived_rows: Mapping[str, dict[str, Row]], installed: Mapping[str, str]
) -> ArchiveTaskOwners:
    settings = archived_rows.get("settings", {})
    collaboration = archived_rows.get("collaboration", {})
    crm_owners = {
        source
        for rows, table, column in (
            (settings, "mp_task_board_list/", "crm_owner"),
            (collaboration, "mp_task_list_location/", "crm_id"),
            (settings, "mp_task_board/", "list_id"),
        )
        for token, row in rows.items()
        if token.startswith(table) and (source := _uuid(row.get(column)))
    }
    record_owners = {
        source
        for token, row in settings.items()
        if token.startswith("mp_task_board_list/")
        and row.get("crm_owner") is None
        and (source := _uuid(row.get("list_id")))
    }
    from_graph = _root_owner_refs(collaboration)
    known = {**installed, **from_graph}
    resolved = {
        source: known[source] for source in (crm_owners - record_owners) & known.keys()
    }
    if any(
        installed.get(source, key) != key for source, key in from_graph.items()
    ) or len(set(resolved.values())) != len(resolved):
        msg = "Archive contains conflicting CRM task owner references"
        raise InvalidBackupError(msg)
    return ArchiveTaskOwners(resolved)
