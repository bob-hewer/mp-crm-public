"""Check candidate record values with the destination's native index types."""

from typing import TYPE_CHECKING, cast

from sqlalchemy import Uuid, bindparam, column, func, select
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.exc import DataError

from mp_crm.core.configuration.backup_archive import (
    InvalidBackupError,
    dependency_issue,
)
from mp_crm.core.configuration.backup_plan import RestorePlan
from mp_crm.core.configuration.backup_projection import Row
from mp_crm.orm.configuration.backup_records import BackupRecordStore, BackupRecordTable
from mp_crm.records.index_definitions import storage_indexes
from mp_crm.relations.models import RelationSpec

if TYPE_CHECKING:
    from uuid import UUID

    from sqlalchemy.ext.asyncio import AsyncSession

    from mp_crm.records.models import IndexDefinition


async def unique_record_issues(
    store: BackupRecordStore,
    plan: RestorePlan,
    tables: dict[str, BackupRecordTable],
    installed_tables: dict[str, BackupRecordTable],
) -> list[Row]:
    issues: list[Row] = []
    if not any(plan.records.values()):
        return issues
    endpoints_by_field = _relation_endpoints(tables)
    records = plan.installed_records.copy()

    async def resulting(owner: str) -> dict[str, Row]:
        if owner not in records:
            table = installed_tables.get(owner)
            records[owner] = await store.read(table) if table else {}
        return records[owner] | plan.records.get(owner, {})

    for owner, descriptor in tables.items():
        for index in storage_indexes(descriptor.definition):
            if not index.unique:
                continue
            endpoints = {
                key: endpoints_by_field[owner, key]
                for key in index.fields
                if descriptor.definition.field(key).type == "relation"
            }
            if not (
                plan.records.get(owner)
                or any(plan.records.get(source) for source, _, _ in endpoints.values())
            ):
                continue
            affected = set(plan.records.get(owner, {}))
            references: dict[str, dict[str, object]] = {}
            for key, (source, spec, forward) in endpoints.items():
                references[key], changed = _relation_values(
                    await resulting(source),
                    plan.records.get(source, {}),
                    spec,
                    forward=forward,
                )
                affected.update(changed)
            values = _indexed_values(await resulting(owner), index.fields, references)
            issues.extend(
                await _duplicate_issues(
                    store.uow.session, descriptor, index, values, affected
                )
            )
    return issues


async def _duplicate_issues(
    session: AsyncSession,
    descriptor: BackupRecordTable,
    index: IndexDefinition,
    values: list[Row],
    affected: set[str],
) -> list[Row]:
    if len(values) <= 1:
        return []
    owner = descriptor.definition.key
    issues: list[Row] = []
    # jsonb_to_recordset uses the same native conversion as restore.
    # A NULL component is distinct in each project-declared unique index.
    cols = descriptor.records.c
    rows = (
        func.jsonb_to_recordset(bindparam("values", type_=JSONB))
        .table_valued(
            *(
                column(key, cols[key].type if key in cols else Uuid())
                for key in ("record_id", *index.fields)
            )
        )
        .render_derived(with_types=True)
    )
    query = (
        select(func.array_agg(rows.c.record_id))
        .group_by(*(rows.c[key] for key in index.fields))
        .having(func.count() > 1)
    )
    try:
        groups = await session.scalars(query, {"values": values})
    except DataError as exc:
        msg = f"Invalid unique index value in {owner}.{index.key}"
        raise InvalidBackupError(msg) from exc
    for duplicates in groups:
        ids = sorted(map(str, cast("list[UUID]", duplicates)))
        issues.extend(
            dependency_issue(
                section=f"records:{owner}",
                entity=owner,
                identity=identity,
                field=index.fields[0] if len(index.fields) == 1 else index.key,
                reference=next(other for other in ids if other != identity),
                expected="record",
                reason="uniqueConflict",
            )
            for identity in sorted(affected.intersection(ids))
        )
    return issues


def _relation_endpoints(
    tables: dict[str, BackupRecordTable],
) -> dict[tuple[str, str], tuple[str, RelationSpec, bool]]:
    endpoints: dict[tuple[str, str], tuple[str, RelationSpec, bool]] = {}
    for owner, descriptor in tables.items():
        for spec in descriptor.relation_specs.values():
            endpoints[owner, spec.source_field] = (owner, spec, True)
            targets = (spec.target,) if spec.target else spec.allowed_targets
            for target in targets:
                if field := spec.inverse_field(target):
                    endpoints[target, field] = (owner, spec, False)
    return endpoints


def _relation_values(
    records: dict[str, Row],
    changes: dict[str, Row],
    spec: RelationSpec,
    *,
    forward: bool,
) -> tuple[dict[str, object], set[str]]:
    references: dict[str, object] = {}
    changed: set[str] = set()
    for source_id, row in records.items():
        for edge in cast("dict[str, list[Row]]", row["relations"]).get(spec.key, []):
            target_id = str(edge["target_id"])
            identity, value = (
                (source_id, target_id) if forward else (target_id, source_id)
            )
            references[identity] = value
            if source_id in changes:
                changed.add(identity)
    return references, changed


def _indexed_values(
    rows: dict[str, Row],
    keys: tuple[str, ...],
    references: dict[str, dict[str, object]],
) -> list[Row]:
    values: list[Row] = []
    for identity, row in rows.items():
        fields = cast("Row", row["values"]) | {
            key: refs.get(identity) for key, refs in references.items()
        }
        if all(fields.get(key) is not None for key in keys):
            values.append({"record_id": identity} | {key: fields[key] for key in keys})
    return values
