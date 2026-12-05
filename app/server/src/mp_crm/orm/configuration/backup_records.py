"""Read and restore physical record rows using server-owned table descriptors."""

from dataclasses import dataclass
from itertools import batched
from typing import cast
from uuid import UUID

from sqlalchemy import Table, select, text

from mp_crm.core.configuration.backup_archive import (
    InvalidBackupError,
    dependency_issue,
)
from mp_crm.core.configuration.backup_plan import RestorePlan
from mp_crm.core.configuration.backup_resources import pack_json
from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.orm.relations.tables import relation_query_table
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.models import ObjectDefinition
from mp_crm.records.registry import Registry
from mp_crm.records.storage import identity_table, objects_table, record_table
from mp_crm.relations.graph import RelationGraph
from mp_crm.relations.models import RelationSpec

Row = dict[str, object]


@dataclass(frozen=True)
class BackupRecordTable:
    definition: ObjectDefinition
    records: Table
    relations: dict[str, Table]
    relation_specs: dict[str, RelationSpec]

    def targets(self, row: Row) -> set[tuple[str, str, str]] | None:
        targets: set[tuple[str, str, str]] = set()
        for key, edges in cast("dict[str, list[Row]]", row["relations"]).items():
            spec = self.relation_specs.get(key)
            if spec is None or (not spec.source_many and len(edges) > 1):
                return None
            columns = set(self.relations[key].c.keys())
            for edge in edges:
                target = (
                    edge.get("target_object_id") if spec.polymorphic else spec.target
                )
                if (
                    set(edge) != columns
                    or not isinstance(target, str)
                    or (spec.polymorphic and target not in spec.allowed_targets)
                ):
                    return None
                targets.add((key, str(edge["target_id"]), target))
        return targets


def record_tables(
    definitions: tuple[ObjectDefinition, ...],
) -> dict[str, BackupRecordTable]:
    graph = RelationGraph(definitions, include_archived_objects=True)
    declared = graph.declared()
    return {
        item.key: BackupRecordTable(
            item,
            record_table(item),
            {
                r.spec.key: relation_query_table(r)
                for r in declared
                if r.source.key == item.key
            },
            {r.spec.key: r.spec for r in declared if r.source.key == item.key},
        )
        for item in definitions
        if item.persistence in {"physical", "system"}
    }


def _name(table: Table) -> str:
    return '"' + table.name.replace('"', '""') + '"'


class BackupRecordStore:
    def __init__(self, uow: SqlAlchemyUnitOfWork, registry: Registry) -> None:
        self.uow, self.registry = uow, registry

    async def descriptors(self) -> dict[str, BackupRecordTable]:
        return record_tables(tuple(await self.registry.all(self.uow.session)))

    async def object_ids(self) -> dict[str, str]:
        return {
            item.key: str(item.id) for item in await self.registry.all(self.uow.session)
        }

    async def existing_record_objects(self, ids: set[str]) -> dict[str, str]:
        existing: dict[str, str] = {}
        for batch in batched(sorted(ids), 1000, strict=False):
            try:
                parsed = [UUID(identity) for identity in batch]
            except ValueError as exc:
                message = "Invalid backup record or relation target ID"
                raise InvalidBackupError(message) from exc
            if any(
                raw != str(identity)
                for raw, identity in zip(batch, parsed, strict=True)
            ):
                message = "Invalid backup record or relation target ID"
                raise InvalidBackupError(message)
            rows = await self.uow.session.execute(
                select(identity_table.c.id, objects_table.c.key)
                .join(objects_table, identity_table.c.object_id == objects_table.c.id)
                .where(identity_table.c.id.in_(parsed))
            )
            existing.update((str(identity), key) for identity, key in rows)
        return existing

    async def lock(self, tables: list[BackupRecordTable]) -> None:
        """Fence record writes during the final conflict comparison and application."""
        names = {_name(identity_table)}
        for descriptor in tables:
            names.add(_name(descriptor.records))
            names.update(map(_name, descriptor.relations.values()))
        sql = "LOCK TABLE " + ", ".join(sorted(names)) + " IN SHARE ROW EXCLUSIVE MODE"
        await self.uow.session.execute(text(sql))

    async def read(self, descriptor: BackupRecordTable) -> dict[str, Row]:
        sql = (
            "SELECT i.id::text, to_jsonb(i) - 'object_id', to_jsonb(r) "  # noqa: S608
            f"FROM record_identity i JOIN {_name(descriptor.records)} r "
            "ON r.record_id=i.id WHERE i.object_id=:object_id ORDER BY i.id"
        )
        rows = await self.uow.session.execute(
            text(sql), {"object_id": descriptor.definition.id}
        )
        by_object_id = {value: key for key, value in (await self.object_ids()).items()}
        by_id: dict[str, Row] = {
            key: {"identity": identity, "values": values, "relations": {}}
            for key, identity, values in rows
        }
        for relation_key, table in descriptor.relations.items():
            edges = await self.uow.session.execute(
                text(
                    f"SELECT source_id::text, to_jsonb(t) FROM {_name(table)} t "  # noqa: S608
                    "ORDER BY source_id, target_id"
                )
            )
            for key, edge in edges:
                if "target_object_id" in edge:
                    edge["target_object_id"] = by_object_id[edge["target_object_id"]]
                relation_map = cast("dict[str, list[Row]]", by_id[key]["relations"])
                relation_map.setdefault(relation_key, []).append(edge)
        return by_id

    async def put_rows(
        self, table: Table, rows: list[Row], *, insert_only: bool = False
    ) -> None:
        if not rows:
            return
        fields = set(table.c.keys())
        if any(set(row) != fields for row in rows):
            msg = f"Columns do not match installed table {table.name}"
            raise InvalidBackupError(msg)
        pk = {col.name for col in table.primary_key}
        columns = ", ".join(f'"{c.name}"' for c in table.primary_key)
        updates = ", ".join(f'"{c}" = EXCLUDED."{c}"' for c in sorted(fields - pk))
        action = f"UPDATE SET {updates}" if updates else "NOTHING"
        name = _name(table)
        sql = (
            f"INSERT INTO {name} SELECT * FROM "  # noqa: S608 - trusted descriptors
            f"jsonb_populate_recordset(NULL::{name}, CAST(:rows AS jsonb)) "
            + ("" if insert_only else f"ON CONFLICT ({columns}) DO {action}")
        )
        await self.uow.session.execute(text(sql), {"rows": pack_json(rows).decode()})

    async def write_values(
        self, descriptor: BackupRecordTable, records: dict[str, Row]
    ) -> None:
        identities: list[Row] = []
        values: list[Row] = []
        for key, record in records.items():
            identity, value = record.get("identity"), record.get("values")
            if (
                not is_string_object(identity)
                or identity.get("id") != key
                or not is_string_object(value)
                or value.get("record_id") != key
            ):
                msg = "Invalid backup record identity"
                raise InvalidBackupError(msg)
            identities.append({**identity, "object_id": str(descriptor.definition.id)})
            values.append(value)
        foreign_identity = await self.uow.session.scalar(
            text(
                "SELECT id FROM record_identity WHERE object_id <> :object_id "
                "AND id IN (SELECT value::uuid FROM "
                "jsonb_array_elements_text(CAST(:ids AS jsonb))) LIMIT 1"
            ),
            {
                "ids": pack_json(list(records)).decode(),
                "object_id": descriptor.definition.id,
            },
        )
        if foreign_identity:
            msg = "Record ID already belongs to a different object"
            raise InvalidBackupError(msg)
        await self.put_rows(identity_table, identities)
        await self.put_rows(descriptor.records, values)

    async def write_edges(
        self, descriptor: BackupRecordTable, records: dict[str, Row]
    ) -> None:
        if not records:
            return
        object_ids = await self.object_ids()
        for key, record in records.items():
            relations = record.get("relations")
            if (
                not is_string_object(relations)
                or set(relations) - descriptor.relations.keys()
            ):
                msg = f"Unknown relationship on record {key}"
                raise InvalidBackupError(msg)
        for relation_key, table in descriptor.relations.items():
            edges: list[Row] = []
            for key, record in records.items():
                source_edges = cast("dict[str, list[Row]]", record["relations"]).get(
                    relation_key, []
                )
                if any(edge.get("source_id") != key for edge in source_edges):
                    msg = f"Invalid relationship on record {key}"
                    raise InvalidBackupError(msg)
                for edge in source_edges:
                    if "target_object_id" in edge:
                        target = object_ids.get(str(edge["target_object_id"]))
                        if target is None:
                            msg = "Missing related object definition"
                            raise InvalidBackupError(msg)
                        edges.append({**edge, "target_object_id": target})
                    else:
                        edges.append(edge)
            sql = (
                f"DELETE FROM {_name(table)} WHERE source_id IN "  # noqa: S608
                "(SELECT value::uuid FROM jsonb_array_elements_text("
                "CAST(:ids AS jsonb)))"
            )
            await self.uow.session.execute(
                text(sql), {"ids": pack_json(list(records)).decode()}
            )
            await self.put_rows(table, edges)


@dataclass(frozen=True)
class _RecordColumns:
    columns: frozenset[str]
    non_nullable: frozenset[str]
    schema_source: str
    retained: bool

    def issues(self, owner: str, identity: str, values: Row) -> list[Row]:
        # Retirement publication can materialize columns absent from the preview
        # descriptor. Preserve its shape exception while checking known NOT NULLs.
        missing = self.columns - values.keys() if not self.retained else set[str]()
        unknown = values.keys() - self.columns if not self.retained else set[str]()
        nulls = {
            key for key in self.non_nullable & values.keys() if values[key] is None
        }
        return [
            dependency_issue(
                section=f"records:{owner}",
                entity="record",
                identity=identity,
                field=key,
                reference=key,
                expected="field",
                reason=reason,
            )
            | {"schemaSource": self.schema_source}
            for reason, keys in (
                ("missingRecordColumn", missing),
                ("unknownRecordColumn", unknown),
                ("nullRecordColumn", nulls),
            )
            for key in sorted(keys)
        ]


async def validate_record_selection(
    store: BackupRecordStore,
    plan: RestorePlan,
    tables: dict[str, BackupRecordTable],
    installed: dict[str, BackupRecordTable],
    sections: dict[str, bytes],
) -> dict[str, set[str]]:
    """Check all record edges against the projected identities before publication."""
    selected: dict[str, set[str]] = {}
    pending: list[tuple[str, str, str, str, str]] = []
    retained = {
        row["object_key"]
        for token, row in plan.extras.get("settings", {}).items()
        if token.startswith("mp_field_retirement/")
        and isinstance(row.get("object_key"), str)
    }
    for owner, rows in plan.records.items():
        descriptor = tables.get(owner)
        section = f"records:{owner}"
        if descriptor is None:
            plan.issues.append(
                dependency_issue(
                    section=section,
                    entity="record",
                    identity=None,
                    field="object",
                    reference=owner,
                    expected="objectKey",
                    reason="missingTarget",
                )
            )
            continue
        physical = (
            installed.get(owner, descriptor)
            if f"entity:{owner}" not in sections
            else descriptor
        )
        columns = _RecordColumns(
            frozenset(physical.records.c.keys()),
            frozenset(col.name for col in physical.records.c if not col.nullable),
            "archive" if f"entity:{owner}" in sections else "destination",
            owner in retained,
        )
        for identity, row in rows.items():
            selected.setdefault(identity, set()).add(owner)
            targets = descriptor.targets(row)
            values = cast("Row", row["values"])
            archive_id = plan.archive_ids.get(identity, identity)
            plan.issues.extend(columns.issues(owner, archive_id, values))
            if targets is None:
                plan.issues.append(
                    dependency_issue(
                        section=section,
                        entity="record",
                        identity=archive_id,
                        field="relations",
                        reference=None,
                        expected="row",
                        reason="invalidRow",
                    )
                )
                continue
            envelope = cast("Row", row["identity"])
            targets.update(
                (field, value, "User")
                for field in ("created_by_user_id", "updated_by_user_id")
                if isinstance(value := envelope.get(field), str)
            )
            pending.append((owner, identity, "id", identity, owner))
            pending.extend(
                (owner, identity, field, target, expected)
                for field, target, expected in sorted(targets)
            )

    existing = await store.existing_record_objects(
        {target for _, _, _, target, _ in pending}
    )
    for owner, identity, field, target, expected in pending:
        actual = {existing[target]} if target in existing else selected.get(target)
        if actual != {expected}:
            plan.issues.append(
                dependency_issue(
                    section=f"records:{owner}",
                    entity="record",
                    identity=plan.archive_ids.get(identity, identity),
                    field=field,
                    reference=plan.archive_ids.get(target, target),
                    expected="record",
                    reason="invalidReference" if actual else "missingTarget",
                )
            )
    return selected
