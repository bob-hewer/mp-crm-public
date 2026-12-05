"""Allocate local records and boards and match exact duplicates before publication."""

from dataclasses import dataclass
from typing import cast
from uuid import uuid4

from mp_crm.core.configuration.backup_archive import InvalidBackupError
from mp_crm.core.configuration.backup_board_identity import (
    TaskGraphReferences,
    plan_board_identities,
    project_board_positions,
    project_board_references,
    project_board_rows,
    project_task_board_refs,
)
from mp_crm.core.configuration.backup_plan import json_object, rows_in
from mp_crm.core.configuration.backup_projection import (
    Row,
    mapped_rows,
    validate_records,
)
from mp_crm.core.configuration.backup_record_identity import plan_record_identities
from mp_crm.core.configuration.backup_resources import pack_json
from mp_crm.core.configuration.backup_rich_text import (
    rich_record_values,
    rich_references,
)
from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.orm.configuration.backup_records import BackupRecordStore, BackupRecordTable


@dataclass(frozen=True)
class InstallationIdentities:
    aliases: dict[str, str]
    objects: dict[str, str]
    protected_users: set[str]


@dataclass(frozen=True)
class BackupIdentityPlan:
    aliases: dict[str, str]
    boards: dict[str, str]
    records: dict[str, dict[str, Row]]
    installed: dict[str, dict[str, Row]]
    settings: dict[str, Row]
    duplicates: set[str]
    service_records: set[str]


async def _archive_record_rows(
    store: BackupRecordStore,
    tables: dict[str, BackupRecordTable],
    archive: dict[str, bytes],
    selected: set[str],
    installation: InstallationIdentities,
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
        if any(installation.objects.get(identity, key) != key for identity in rows):
            msg = "Archive record object disagrees with its installation identity"
            raise InvalidBackupError(msg)
        source[key] = (
            {
                identity: row
                for identity, row in rows.items()
                if identity not in installation.protected_users
            }
            if key == "User"
            else rows
        )
        if table := tables.get(key):
            installed[key] = await store.read(table)
    return source, installed


async def _installed_external_links(
    store: BackupRecordStore,
    source: dict[str, dict[str, Row]],
    fixed: dict[str, str],
    rich_fields: dict[str, set[str]],
    owner_references: set[str],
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
    external.update(owner_references - records - fixed.keys())
    for owner, rows in source.items():
        fields = rich_fields.get(owner, set())
        for row in rows.values():
            values = cast("Row", row["values"])
            external.update(
                identity
                for key in fields & values.keys()
                for _, identity in rich_references(values[key])
                if identity not in records and identity not in fixed
            )
    return {
        identity: identity for identity in await store.existing_record_objects(external)
    }


def _source_rich_fields(
    source: dict[str, dict[str, Row]],
    archive: dict[str, bytes],
    installed: dict[str, set[str]],
) -> dict[str, set[str]]:
    result = installed.copy()
    for owner in source:
        if payload := archive.get("entity:" + owner):
            try:
                fields = json_object(payload).get("fields")
            except InvalidBackupError:
                # The selection may omit a broken schema document. In that case
                # only the installed descriptor can declare a rich text field.
                continue
            if is_string_object(fields):
                result[owner] = {
                    key
                    for key, spec in fields.items()
                    if is_string_object(spec) and spec.get("type") == "rich_text"
                }
    return result


async def plan_archive_rows(  # noqa: PLR0913 - explicit archive and target inputs.
    store: BackupRecordStore,
    tables: dict[str, BackupRecordTable],
    archive: dict[str, bytes],
    selected: set[str],
    settings: dict[str, Row],
    installed_settings: dict[str, Row],
    installation: InstallationIdentities,
    root_sources: dict[str, str],
    root_targets: dict[str, str],
) -> BackupIdentityPlan:
    source, installed = await _archive_record_rows(
        store, tables, archive, selected, installation
    )
    fixed = installation.aliases
    installed_rich = {
        key: {f.key for f in table.definition.fields if f.type == "rich_text"}
        for key, table in tables.items()
    }
    source_rich = _source_rich_fields(source, archive, installed_rich)
    allocated: dict[tuple[str, str], str] = {}

    def allocate(kind: str, identity: str) -> str:
        key = kind, identity
        if key not in allocated:
            allocated[key] = str(uuid4())
        return allocated[key]

    src_graph = TaskGraphReferences.from_rows(settings, root_sources)
    dst_graph = TaskGraphReferences.from_rows(installed_settings, root_targets)
    # Records-only archives can refer directly to boards still present in
    # this installation. Archive-provided definitions take precedence.
    comparison = TaskGraphReferences(
        dst_graph.boards | src_graph.boards,
        dst_graph.stages | src_graph.stages,
        src_graph.root_owners,
    )
    owners = set(root_sources) | {
        owner
        for token, row in settings.items()
        if token.startswith("mp_task_board_list/")
        and isinstance(owner := row.get("record_owner"), str)
    }
    external = await _installed_external_links(
        store, source, fixed, source_rich, owners
    )
    fixed = fixed | external
    aliases = plan_record_identities(
        source,
        installed,
        fixed,
        allocate,
        source_rich=source_rich,
        installed_rich=installed_rich,
        source_tasks=comparison,
        installed_tasks=dst_graph,
    )
    roots = {
        task: local_task
        for owner, task in root_sources.items()
        if (local_task := root_targets.get(aliases.get(owner, owner))) is not None
    }
    aliases.update(roots)
    fixed = fixed | roots
    board_rows = {
        token: row
        for token, row in settings.items()
        if token.startswith("mp_task_board/")
    }
    projected_board_refs = project_board_references(board_rows, aliases)
    boards = plan_board_identities(projected_board_refs, installed_settings, allocate)
    if "Task" in source:
        source["Task"] = project_task_board_refs(source["Task"], boards)
    projected_boards = project_board_positions(
        project_board_rows(projected_board_refs, boards), installed_settings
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
    for owner, rows in source.items():
        if fields := source_rich.get(owner):
            source[owner] = {
                identity: row
                | {
                    "values": rich_record_values(
                        cast("Row", row["values"]), fields, aliases
                    )
                }
                for identity, row in rows.items()
            }
    # Board graph references have already been projected in their own namespace.
    return BackupIdentityPlan(
        aliases,
        boards,
        source,
        installed,
        mapped_settings,
        duplicates,
        set(fixed.values()),
    )


def plan_feed_sequences(
    incoming: dict[str, Row], installed: dict[str, Row]
) -> dict[str, Row]:
    """Match immutable history events by projected content, preserving multiplicity.

    Sequence numbers are local pagination cursors. Assign new ones in source
    order after all local events. Restore holds the supplemental table lock.
    """
    prefix = "mp_record_feed/"

    def events(rows: dict[str, Row]) -> list[tuple[int, bytes, Row]]:
        found: list[tuple[int, bytes, Row]] = []
        for token, row in rows.items():
            if token.startswith(prefix):
                sequence = row.get("sequence")
                if (
                    type(sequence) is not int
                    or sequence <= 0
                    or token != f"{prefix}[{sequence}]"
                ):
                    msg = "Invalid feed event sequence"
                    raise InvalidBackupError(msg)
                signature = pack_json(
                    {key: value for key, value in row.items() if key != "sequence"}
                )
                found.append((sequence, signature, row))
        return sorted(found, key=lambda event: event[0])

    # Pop from descending lists to reuse earlier local events first.
    local = events(installed)
    matches: dict[bytes, list[int]] = {}
    for sequence, signature, _ in reversed(local):
        matches.setdefault(signature, []).append(sequence)
    highest = local[-1][0] if local else 0
    projected = {
        token: row for token, row in incoming.items() if not token.startswith(prefix)
    }
    for _, signature, row in events(incoming):
        if candidates := matches.get(signature):
            sequence = candidates.pop()
        else:
            highest += 1
            sequence = highest
        projected[f"{prefix}[{sequence}]"] = row | {"sequence": sequence}
    return projected
