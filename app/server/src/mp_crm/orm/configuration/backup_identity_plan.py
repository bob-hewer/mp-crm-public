"""Allocate local records and boards and match exact duplicates before publication."""

from collections.abc import Mapping
from dataclasses import dataclass
from typing import cast
from uuid import uuid4

from mp_crm.core.configuration.backup_archive import InvalidBackupError
from mp_crm.core.configuration.backup_board_identity import (
    plan_board_identities,
    project_board_positions,
    project_board_references,
    project_board_rows,
)
from mp_crm.core.configuration.backup_plan import rows_in
from mp_crm.core.configuration.backup_projection import (
    Row,
    mapped_rows,
    validate_records,
)
from mp_crm.core.configuration.backup_record_identity import plan_record_identities
from mp_crm.core.configuration.backup_resources import pack_json
from mp_crm.orm.configuration.backup_records import BackupRecordStore, BackupRecordTable


@dataclass(frozen=True)
class BackupIdentityPlan:
    aliases: dict[str, str]
    records: dict[str, dict[str, Row]]
    installed: dict[str, dict[str, Row]]
    settings: dict[str, Row]
    duplicates: set[str]
    service_records: set[str]


def _with_task_boards(
    records: dict[str, dict[str, Row]], aliases: Mapping[str, str]
) -> dict[str, dict[str, Row]]:
    if not aliases or "Task" not in records:
        return records
    tasks: dict[str, Row] = {}
    for key, row in records["Task"].items():
        values = cast("Row", row.get("values"))
        board_fields = {
            field: aliases.get(value, value)
            for field in ("boardId", "stageId")
            if isinstance(value := values.get(field), str)
        }
        tasks[key] = row | {"values": values | board_fields}
    return records | {"Task": tasks}


def _validate_task_board_refs(tasks: dict[str, Row], boards: dict[str, Row]) -> None:
    for row in tasks.values():
        values = cast("Row", row["values"])
        if (board := values.get("boardId")) is None:
            continue
        token = f"mp_task_board/{pack_json([board]).decode()}"
        if token not in boards:
            msg = "Task requires its board in the archive selection or destination"
            raise InvalidBackupError(msg)


async def _archive_record_rows(
    store: BackupRecordStore,
    tables: dict[str, BackupRecordTable],
    archive: dict[str, bytes],
    selected: set[str],
    excluded_users: set[str],
) -> tuple[dict[str, dict[str, Row]], dict[str, dict[str, Row]]]:
    source: dict[str, dict[str, Row]] = {}
    installed: dict[str, dict[str, Row]] = {}
    for section in sorted(archive):
        if not section.startswith("records:"):
            continue
        key = section[8:]
        try:
            rows = rows_in(archive[section])
            validate_records(rows)
        except InvalidBackupError:
            if section in selected:
                raise
            continue
        source[key] = (
            {
                identity: row
                for identity, row in rows.items()
                if identity not in excluded_users
            }
            if key == "User"
            else rows
        )
        if table := tables.get(key):
            installed[key] = await store.read(table)
    return source, installed


async def _installed_external_links(
    store: BackupRecordStore, source: dict[str, dict[str, Row]], fixed: dict[str, str]
) -> dict[str, str]:
    records = {identity for rows in source.values() for identity in rows}
    external = {
        str(edge["target_id"])
        for rows in source.values()
        for row in rows.values()
        for edges in cast("dict[str, list[Row]]", row["relations"]).values()
        for edge in edges
        if edge["target_id"] not in records and edge["target_id"] not in fixed
    }
    return {
        identity: identity for identity in await store.existing_record_objects(external)
    }


async def plan_archive_rows(  # noqa: PLR0913 - explicit archive and target inputs.
    store: BackupRecordStore,
    tables: dict[str, BackupRecordTable],
    archive: dict[str, bytes],
    selected: set[str],
    settings: dict[str, Row],
    installed_settings: dict[str, Row],
    fixed: dict[str, str],
    excluded_users: set[str],
    root_sources: dict[str, str],
    root_targets: dict[str, str],
) -> BackupIdentityPlan:
    source, installed = await _archive_record_rows(
        store, tables, archive, selected, excluded_users
    )
    external = await _installed_external_links(store, source, fixed)
    fixed = fixed | external

    allocated: dict[tuple[str, str], str] = {}

    def allocate(kind: str, identity: str) -> str:
        key = kind, identity
        if key not in allocated:
            allocated[key] = str(uuid4())
        return allocated[key]

    ordinary = {key: rows for key, rows in source.items() if key != "Task"}
    preliminary = plan_record_identities(ordinary, installed, fixed, allocate)
    roots = {
        task: local_task
        for owner, task in root_sources.items()
        if (local_task := root_targets.get(preliminary.get(owner, owner))) is not None
    }
    fixed = fixed | roots
    board_rows = {
        token: row
        for token, row in settings.items()
        if token.startswith("mp_task_board/")
    }
    projected_board_refs = project_board_references(board_rows, preliminary)
    boards = plan_board_identities(projected_board_refs, installed_settings, allocate)
    source = _with_task_boards(source, boards)
    aliases = plan_record_identities(source, installed, fixed, allocate)
    if project_board_references(board_rows, aliases) != projected_board_refs:
        msg = "Task board references changed while remapping the source records"
        raise InvalidBackupError(msg)
    if any(
        root_targets.get(aliases.get(owner, owner)) != roots[task]
        for owner, task in root_sources.items()
        if task in roots
    ):
        msg = "A CRM root task no longer matches the destination owner"
        raise InvalidBackupError(msg)

    projected_boards = project_board_positions(
        project_board_rows(projected_board_refs, boards), installed_settings
    )
    if "records:Task" in selected:
        _validate_task_board_refs(
            source.get("Task", {}),
            installed_settings | (projected_boards if "settings" in selected else {}),
        )
    ordinary_settings = {
        token: row for token, row in settings.items() if token not in board_rows
    }
    mapped_settings = (
        mapped_rows(ordinary_settings, "settings", aliases) | projected_boards
    )
    duplicates = {
        aliases[identity]
        for key, rows in source.items()
        for identity in rows.keys() - fixed.keys()
        if aliases[identity] in installed.get(key, {})
    } | (projected_boards.keys() & installed_settings.keys())
    if boards.keys() & aliases.keys():
        msg = "Archive shares an identity between a task board and a record"
        raise InvalidBackupError(msg)
    return BackupIdentityPlan(
        aliases | boards,
        source,
        installed,
        mapped_settings,
        duplicates,
        set(fixed.values()),
    )
