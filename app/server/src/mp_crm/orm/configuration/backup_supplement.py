"""Portable business settings and user-owned data outside the record registry."""

import base64
import binascii
import hashlib
import json
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import timedelta
from graphlib import CycleError, TopologicalSorter
from typing import cast
from uuid import UUID, uuid4

from sqlalchemy import Connection, MetaData, Table, delete, func, inspect, select, text
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.exc import IntegrityError

from mp_crm.core.configuration.backup_archive import (
    BackupDependencyError,
    InvalidBackupError,
    dependency_issue,
)
from mp_crm.core.configuration.backup_board_identity import (
    board_assignment_issues,
    changes_board_catalogue,
    validate_board_catalogue,
)
from mp_crm.core.configuration.backup_feed import (
    export_feed_fields,
    restore_feed_fields,
)
from mp_crm.core.configuration.backup_resources import pack_json
from mp_crm.core.configuration.backup_task_owners import root_binding_issues
from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.core.execution.context import mutation_context
from mp_crm.core.execution.i_change_recorder import IChangeRecorder
from mp_crm.core.workflows.i_execution_repository import IWorkflowExecutionRepository
from mp_crm.files.i_storage import IBlobStorage
from mp_crm.orm.collaboration.tables import attachments, blob_deletions
from mp_crm.orm.configuration.backup_records import BackupRecordStore, Row
from mp_crm.orm.configuration.pipelines import CandidateWorkflowLookup
from mp_crm.orm.configuration.preference_defaults import preference_baseline
from mp_crm.orm.database import Database
from mp_crm.orm.presentation.preference_repository import PreferenceRepository
from mp_crm.orm.record_number_counters import restore_number_counter
from mp_crm.presentation.i_preference_repository import IPreferenceRepository
from mp_crm.presentation.preference_scopes import effective_preferences
from mp_crm.presentation.preferences import PreferenceState, prepare_preferences
from mp_crm.records.field_catalogue import readable_fields
from mp_crm.records.generated_values import NumberCounterState, number_counter_state
from mp_crm.records.models import ObjectDefinition
from mp_crm.records.storage import (
    crm_task_roots,
    expression_revisions,
    expression_states,
    fields_table,
    objects_table,
    record_number_counters,
)

# Operational jobs, sessions, API tokens, private keys and release/schema
# ledgers are installation-local.
SECTIONS = {
    "counters": (),
    "credentials": ("auth_credential",),
    "access": (
        "access_group_member",
        "access_group_role",
        "access_user_role",
        "access_role_permission",
    ),
    "settings": (
        "mp_phone_defaults",
        "mp_field_retirement",
        "mp_task_type_catalog",
        "mp_kanban_board",
        "mp_kanban_position",
        "mp_task_board",
        "mp_task_board_list",
    ),
    "workflows": ("mp_workflow", "mp_workflow_version", "mp_workflow_action"),
    "preferences": (
        "mp_user_preference",
        "mp_filter_preset",
        "mp_filter_favorite",
        "mp_record_favorite",
        "mp_task_workspace_order",
        "mp_task_assignment_seen",
        "mp_user_notification",
    ),
    "collaboration": (
        expression_revisions.name,
        expression_states.name,
        "mp_attachment",
        "mp_record_comment",
        "mp_record_feed",
        "mp_pipeline_history",
        "mp_crm_task_root",
        "mp_board_booking_session",
        "mp_task_list_location",
        "mp_task_reminder",
        "mp_task_repeat_occurrence",
    ),
}
_METADATA_COLUMNS = (
    "object_id",
    "parent_object_id",
    "status_field_id",
    "root_object_id",
)
_TASK_METADATA_COLUMNS = {
    "mp_task_board": ("list_id",),
    "mp_task_board_list": ("crm_owner", "list_id"),
    "mp_task_list_location": ("crm_id",),
}


@dataclass(frozen=True)
class _MetadataReferences:
    objects: dict[str, str]
    fields: dict[str, str]

    def by_key(self) -> dict[str, str]:
        # Field keys include the owning object, so the two logical namespaces
        # are disjoint even when the underlying UUID values coincide.
        return {
            key: identity
            for mapping in (self.objects, self.fields)
            for identity, key in mapping.items()
        }


def _invalid_owner_slot(table: str, row: Row) -> str | None:
    if table == "mp_task_board_list":
        crm, record = row.get("crm_owner"), row.get("record_owner")
        if (crm is None) == (record is None):
            return "crm_owner"
        if row.get("list_id") != (crm if record is None else record):
            return "list_id"
    if table == "mp_task_list_location":
        kind = row.get("kind")
        if kind not in ("list", "crm", "inbox") or (kind == "crm") != (
            row.get("crm_id") is not None
        ):
            return "crm_id"
    return None


def task_owner_issues(
    rows: Mapping[str, Row], settings: Mapping[str, Row], object_keys: set[str]
) -> list[Row]:
    issues: list[Row] = []
    for token, row in rows.items():
        table = token.partition("/")[0]
        if table not in {
            "mp_task_board_list",
            "mp_task_list_location",
            "mp_task_board",
        }:
            continue
        field = {
            "mp_task_board_list": "crm_owner",
            "mp_task_list_location": "crm_id",
            "mp_task_board": "list_id",
        }[table]
        ref = row.get(field)
        if invalid := _invalid_owner_slot(table, row):
            expected, reason = (
                "taskBoardList" if field != "crm_id" else "objectKey",
                "invalidReference",
            )
            field, ref = invalid, row.get(invalid)
        elif table == "mp_task_board":
            parent = f"mp_task_board_list/{pack_json([ref]).decode()}"
            if parent in rows or parent in settings:
                continue
            expected, reason = "taskBoardList", "missingTarget"
        else:
            if ref is None or (isinstance(ref, str) and ref in object_keys):
                continue
            expected, reason = "objectKey", "missingTarget"
            try:
                UUID(str(ref))
                reason = "missingOwnerEvidence"
            except ValueError:
                pass
        issues.append(
            dependency_issue(
                section="collaboration" if field == "crm_id" else "settings",
                entity=table,
                identity=row.get("id", row.get("task_id", row.get("list_id"))),
                field=field,
                reference=ref,
                expected=expected,
                reason=reason,
            )
        )
    return issues


class BackupSupplement:
    def __init__(  # noqa: PLR0913 - restore service dependencies.
        self,
        records: BackupRecordStore,
        blobs: IBlobStorage,
        database: Database,
        preferences: IPreferenceRepository,
        journal: IChangeRecorder,
        workflows: IWorkflowExecutionRepository,
    ) -> None:
        self.workflows = workflows
        self.database = database
        self.records, self.blobs = records, blobs
        self.preferences, self.journal = preferences, journal

    async def descriptors(self, section: str) -> list[Table]:
        return await self._descriptors(SECTIONS[section])

    async def _descriptors(
        self, names: tuple[str, ...], *, dependency_order: bool = False
    ) -> list[Table]:
        connection = await self.records.uow.session.connection()

        def reflect(sync: Connection) -> list[Table]:
            inspector = inspect(sync)
            existing = set(inspector.get_table_names())
            ordered = tuple(name for name in names if name in existing)
            if dependency_order:
                foreign_keys = inspector.get_multi_foreign_keys(filter_names=ordered)
                dependencies = {
                    name: tuple(
                        fk["referred_table"]
                        for fk in foreign_keys.get((None, name), ())
                        if fk["referred_schema"]
                        in (None, inspector.default_schema_name)
                        and fk["referred_table"] in ordered
                        and fk["referred_table"] != name
                    )
                    for name in ordered
                }
                try:
                    ordered = tuple(TopologicalSorter(dependencies).static_order())
                except CycleError as exc:
                    msg = "Backup supplemental tables have a circular dependency"
                    raise InvalidBackupError(msg) from exc
            metadata = MetaData()
            return [
                Table(name, metadata, autoload_with=sync, resolve_fks=False)
                for name in ordered
            ]

        return await connection.run_sync(reflect)

    async def metadata_refs(self) -> _MetadataReferences:
        objects: dict[str, str] = {}
        fields: dict[str, str] = {}
        for definition in await self.records.registry.all(self.records.uow.session):
            objects[str(definition.id)] = definition.key
            for field in readable_fields(definition):
                fields[str(field.id)] = definition.key + "." + field.key
        return _MetadataReferences(objects, fields)

    async def task_owner_refs(self) -> dict[str, str]:
        result = await self.records.uow.session.execute(
            select(objects_table.c.id, objects_table.c.key)
        )
        return {str(identity): key for identity, key in result}

    async def crm_root_refs(self) -> dict[str, str]:
        roots = await self.records.uow.session.execute(
            select(crm_task_roots.c.record_id, crm_task_roots.c.task_id)
        )
        return {str(record): str(task) for record, task in roots}

    async def validate_task_dependencies(
        self,
        rows: Mapping[str, Row],
        definitions: tuple[ObjectDefinition, ...],
        hook_objects: dict[UUID, str | None],
        *,
        tasks: Mapping[str, Row] | None = None,
    ) -> None:
        object_keys = {item.key for item in definitions}
        boards = changes_board_catalogue(rows)
        settings = await self.read("settings") if boards or tasks else {}
        issues = task_owner_issues(rows, settings, object_keys)
        roots = {
            token: row
            for token, row in rows.items()
            if token.startswith("mp_crm_task_root/")
        }
        if boards or tasks or roots:
            # Retained tasks still use board stages and root bindings. Only
            # accepted record replacements supersede their values and edges.
            retained: dict[str, Row] = {}
            if (boards or roots) and (
                descriptor := (await self.records.descriptors()).get("Task")
            ):
                retained = await self.records.read(descriptor)
            changes = dict(tasks or {})
            if roots or changes:
                existing_roots = await self.records.uow.session.execute(
                    select(crm_task_roots)
                )
                previous: dict[str, Row] = {
                    f"mp_crm_task_root/{pack_json([str(row.record_id)]).decode()}": {
                        "record_id": str(row.record_id),
                        "task_id": str(row.task_id),
                        "object_key": row.object_key,
                    }
                    for row in existing_roots
                }
                root_tasks = {str(row.get("task_id")) for row in roots.values()}
                affected = {key: retained[key] for key in root_tasks if key in retained}
                issues.extend(root_binding_issues(affected | changes, previous, roots))
            if boards or changes:
                issues.extend(
                    board_assignment_issues(
                        (retained if boards else {}) | changes, settings | dict(rows)
                    )
                )
        if boards:
            issues.extend(
                await validate_board_catalogue(
                    settings | dict(rows),
                    definitions,
                    CandidateWorkflowLookup(self.workflows, hook_objects),
                )
            )
        if issues:
            raise BackupDependencyError(issues)

    async def read(self, section: str, *, lock: bool = False) -> dict[str, Row]:
        if section == "counters":
            statement = select(objects_table.c.key, objects_table.c.untitled_counter)
            if lock:
                statement = statement.with_for_update()
            counts: dict[str, Row] = {
                key: {"count": counter}
                for key, counter in await self.records.uow.session.execute(statement)
            }
            for key, counters in (
                await self._record_number_counters(lock=lock)
            ).items():
                counts[key]["generated"] = counters
            return counts
        refs = await self.metadata_refs()
        result: dict[str, Row] = {}
        for table in await self.descriptors(section):
            if lock:
                await self.records.uow.session.execute(
                    text(f'LOCK TABLE "{table.name}" IN SHARE ROW EXCLUSIVE MODE')
                )
            statement = (
                # Parentage, not the UUID spelling, determines the namespace.
                "SELECT to_jsonb(t) || jsonb_build_object('crm_owner', p.crm_owner)"
                " FROM mp_task_board t JOIN mp_task_board_list p USING (list_id)"
                if table.name == "mp_task_board"
                else f'SELECT to_jsonb(t) FROM "{table.name}" t'  # noqa: S608 - allowlist
            )
            rows = await self.records.uow.session.scalars(text(statement))
            for row in rows:
                self._export_metadata(row, refs, table.name)
                if table.name == "mp_record_feed":
                    export_feed_fields(row, refs.fields)
                if table.name == "mp_field_retirement":
                    owner = await self.records.registry.get(
                        self.records.uow.session, row["object_key"]
                    )
                    row["definition"] = json.loads(owner.snapshot)["fields"][
                        row["field_key"]
                    ]
                key = pack_json([row[col.name] for col in table.primary_key]).decode()
                if table.name == "mp_attachment":
                    row["content"] = await self._attachment_content(row)
                result[f"{table.name}/{key}"] = row
        return result

    async def _record_number_counters(
        self, *, lock: bool
    ) -> dict[str, dict[str, NumberCounterState]]:
        table = record_number_counters
        statement = (
            select(
                objects_table.c.key.label("object_key"),
                fields_table.c.key.label("field_key"),
                table,
            )
            .join_from(table, fields_table, fields_table.c.id == table.c.field_id)
            .join(objects_table, objects_table.c.id == fields_table.c.object_id)
            .order_by(objects_table.c.key, fields_table.c.key)
        )
        if lock:
            statement = statement.with_for_update(of=table)
        result: dict[str, dict[str, NumberCounterState]] = {}
        for row in (await self.records.uow.session.execute(statement)).mappings():
            value = number_counter_state(
                {key: row[key] for key in NumberCounterState.__required_keys__}
            )
            if value is None:
                raise AssertionError
            result.setdefault(str(row["object_key"]), {})[str(row["field_key"])] = value
        return result

    @staticmethod
    def _export_metadata(row: Row, refs: _MetadataReferences, table: str) -> None:
        record_list = row.get("crm_owner") is None
        if table == "mp_task_board":
            row.pop("crm_owner")
        for column in _metadata_columns(table):
            source = row.get(column)
            if source is None or (column == "list_id" and record_list):
                continue
            mapping = (
                refs.fields
                if column in {"status_field_id", "field_id"}
                else refs.objects
            )
            if not isinstance(source, str) or source not in mapping:
                msg = f"Cannot export unresolved schema reference {table}.{column}"
                raise InvalidBackupError(msg)
            row[column] = mapping[source]

    async def _attachment_content(self, row: Row) -> str:
        content = await self.blobs.get(
            str(row.pop("backend")), str(row.pop("blob_key"))
        )
        if hashlib.sha256(content).hexdigest() != row["checksum"]:
            msg = "Stored attachment checksum mismatch"
            raise InvalidBackupError(msg)
        return base64.b64encode(content).decode()

    async def write(self, section: str, rows: Mapping[str, Row]) -> None:
        await self.write_sections({section: rows})

    async def write_sections(self, sections: Mapping[str, Mapping[str, Row]]) -> None:
        if counters := sections.get("counters"):
            await self._write_counters(counters)
        pending: dict[str, dict[str, Row]] = {}
        for section, rows in sections.items():
            if section == "counters":
                continue
            for token, row in rows.items():
                name = token.partition("/")[0]
                if name not in SECTIONS[section]:
                    msg = "Backup contains unsupported data tables"
                    raise InvalidBackupError(msg)
                pending.setdefault(name, {})[token] = row
        if not pending:
            return
        ids = (await self.metadata_refs()).by_key()
        tables = await self._descriptors(tuple(pending), dependency_order=True)
        for table in tables:
            await self._write_table(table, pending.pop(table.name), ids)
        if pending:
            msg = "Backup contains unsupported data tables"
            raise InvalidBackupError(msg)

    async def _write_table(
        self, table: Table, rows: Mapping[str, Row], ids: dict[str, str]
    ) -> None:
        values: list[Row] = []
        for token, source in sorted(rows.items()):
            row = dict(source)
            if table.name == "mp_field_retirement":
                row.pop("definition", None)
            item = pack_json([row.get(col.name) for col in table.primary_key]).decode()
            if token != f"{table.name}/{item}":
                msg = "Invalid backup row key"
                raise InvalidBackupError(msg)
            if (
                table.name == "mp_workflow_version"
                and await self.records.uow.session.scalar(
                    select(table.c.id).where(table.c.id == row["id"])
                )
            ):
                msg = "Published workflow versions are immutable."
                raise InvalidBackupError(msg)
            await self._retain_workflow_revision(table, row)
            if table.name == "mp_record_feed":
                restore_feed_fields(row, ids)
            self._resolve_metadata(row, ids, table.name)
            if table.name == "mp_attachment":
                await self._stage_blob(row)
            values.append(row)
        preference_versions = (
            await self._prepare_preferences(table, values)
            if table.name == "mp_user_preference"
            else {}
        )
        try:
            await self.records.put_rows(
                table, values, insert_only=table.name == "mp_workflow_version"
            )
        except IntegrityError as exc:
            if getattr(exc.orig, "sqlstate", None) == "23503":
                msg = f"Missing required backup dependency for {table.name}"
                raise InvalidBackupError(msg) from exc
            raise
        await self._advance_sequences(table, values)
        if preference_versions:
            self._publish_preferences(preference_versions)

    async def _prepare_preferences(
        self, table: Table, rows: list[Row]
    ) -> dict[UUID, int]:
        # The restore plan holds a write lock on this table. Its local versions
        # fence both optimistic edits and the prepared browser snapshots.
        session = self.records.uow.session
        epoch, baseline = await preference_baseline(session)
        current = dict(
            (await session.execute(select(table.c.user_id, table.c.version))).all()
        )
        written: dict[UUID, int] = {}
        for row in rows:
            version, stored = row.get("version"), row.get("values_json")
            if type(version) is not int or version < 1 or not isinstance(stored, str):
                msg = "Invalid archived user preferences"
                raise InvalidBackupError(msg)
            try:
                user = UUID(str(row.get("user_id")))
                values = effective_preferences(json.loads(stored), baseline)
            except (ValueError, RecursionError) as exc:
                msg = "Invalid archived user preferences"
                raise InvalidBackupError(msg) from exc
            row["version"] = next_version = max(version, current.get(user, 0) + 1)
            written[user] = epoch + next_version
            prepare_preferences(PreferenceState(written[user], values))
        return written

    def _publish_preferences(self, written: Mapping[UUID, int]) -> None:
        with mutation_context(ignore_workflows=True):
            for user, version in written.items():
                if isinstance(self.preferences, PreferenceRepository):
                    self.preferences.defer_publication(user)
                self.journal.action(
                    "ui.preferences.update", "User", user, {"version": version}
                )

    async def _retain_workflow_revision(self, table: Table, row: Row) -> None:
        if table.name not in {"mp_workflow", "mp_workflow_action"}:
            return
        # The configuration publisher has already restored the draft/action projection.
        existing = (
            (
                await self.records.uow.session.execute(
                    select(table).where(table.c.id == row["id"])
                )
            )
            .mappings()
            .one()
        )
        revision = int(existing["revision"])
        if table.name == "mp_workflow":
            old_pin = existing["published_version_id"]
            changed = (
                existing["active"] != row["active"]
                or (str(old_pin) if old_pin else None) != row["published_version_id"]
            )
            revision += int(changed)
            row["activation_generation"] = max(
                int(existing["activation_generation"])
                + int(changed and old_pin is not None),
                int(str(row["activation_generation"])),
            )
        row["revision"] = max(revision, int(str(row["revision"])))

    @staticmethod
    def _resolve_metadata(row: Row, ids: dict[str, str], table: str) -> None:
        for col in _metadata_columns(table):
            if col in row and row[col] is not None:
                mapped = ids.get(str(row[col]))
                if mapped is None:
                    if col == "list_id":
                        # Record-owned lists keep their portable record UUID.
                        continue
                    msg = f"Missing schema dependency: {row[col]}"
                    raise InvalidBackupError(msg)
                row[col] = mapped

    async def _write_counters(self, rows: Mapping[str, Row]) -> None:
        for key, row in rows.items():
            count = row.get("count")
            generated = row.get("generated", {})
            if type(count) is not int or count < 0 or not is_string_object(generated):
                msg = "Invalid object naming counter"
                raise InvalidBackupError(msg)
            await self.records.uow.session.execute(
                objects_table.update()
                .where(objects_table.c.key == key)
                .values(
                    untitled_counter=func.greatest(
                        objects_table.c.untitled_counter, count
                    )
                )
            )
            if generated:
                session = self.records.uow.session
                owner = await self.records.registry.get(session, key)
                for field_key, raw in generated.items():
                    field = owner.field(field_key)
                    state = number_counter_state(raw)
                    if field.type not in {"auto_number", "expression"} or state is None:
                        msg = "Invalid generated record numbering counter"
                        raise InvalidBackupError(msg)
                    await restore_number_counter(session, field, state)

    async def _advance_sequences(self, table: Table, values: list[Row]) -> None:
        if values:
            for column in table.columns:
                if column.identity is not None:
                    await self._advance_sequence(
                        table,
                        column.name,
                        max(int(str(row[column.name])) for row in values),
                    )

    async def _advance_sequence(self, table: Table, column: str, highest: int) -> None:
        await self.records.uow.session.execute(
            text(
                "SELECT setval(seq, :highest, true) "
                "FROM (SELECT pg_get_serial_sequence(:name, :col)::regclass AS seq) s "
                "WHERE :highest >= coalesce(pg_sequence_last_value(seq), 0)"
            ),
            {"name": table.name, "col": column, "highest": highest},
        )

    async def _stage_blob(self, row: Row) -> None:
        content = attachment_bytes(row)
        row.pop("content")
        key = uuid4().hex
        # The independent reservation survives a failed or uncertain outer commit.
        async with self.database.engine.begin() as conn:
            await conn.execute(
                blob_deletions.insert().values(
                    backend=self.blobs.backend,
                    blob_key=key,
                    retry_at=func.clock_timestamp() + timedelta(days=3),
                )
            )
        await self.blobs.put(key, content)
        session = self.records.uow.session
        previous = (
            await session.execute(
                select(attachments.c.backend, attachments.c.blob_key).where(
                    attachments.c.id == row["id"]
                )
            )
        ).first()
        if previous:
            await session.execute(
                insert(blob_deletions)
                .values(
                    backend=previous.backend,
                    blob_key=previous.blob_key,
                    retry_at=func.clock_timestamp() + timedelta(days=3),
                )
                .on_conflict_do_nothing()
            )
        await session.execute(
            delete(blob_deletions).where(
                blob_deletions.c.backend == self.blobs.backend,
                blob_deletions.c.blob_key == key,
            )
        )
        row.update(backend=self.blobs.backend, blob_key=key)


def _metadata_columns(table: str) -> tuple[str, ...]:
    if table in {expression_revisions.name, expression_states.name}:
        return ("field_id",)
    return _METADATA_COLUMNS + _TASK_METADATA_COLUMNS.get(table, ())


def attachment_bytes(row: Row) -> bytes:
    """Validate embedded file bytes before reserving storage or writing metadata."""
    try:
        content = base64.b64decode(cast("str", row.get("content")), validate=True)
    except (ValueError, KeyError, TypeError, binascii.Error) as exc:
        msg = "Invalid attachment content"
        raise InvalidBackupError(msg) from exc
    if len(content) != row.get("size") or hashlib.sha256(
        content
    ).hexdigest() != row.get("checksum"):
        msg = "Invalid attachment checksum"
        raise InvalidBackupError(msg)
    return content
