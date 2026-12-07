"""Check candidate record values with the destination's native index types."""

from typing import TYPE_CHECKING, cast

from sqlalchemy import bindparam, column, func, select
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.exc import DataError
from sqlalchemy.ext.asyncio import AsyncSession

from mp_crm.core.configuration.backup_archive import (
    InvalidBackupError,
    dependency_issue,
)
from mp_crm.core.configuration.backup_plan import RestorePlan
from mp_crm.core.configuration.backup_projection import Row
from mp_crm.orm.configuration.backup_records import BackupRecordTable
from mp_crm.records.index_definitions import storage_indexes

if TYPE_CHECKING:
    from uuid import UUID


async def unique_record_issues(
    session: AsyncSession, plan: RestorePlan, tables: dict[str, BackupRecordTable]
) -> list[Row]:
    issues: list[Row] = []
    for owner, changed in plan.records.items():
        descriptor = tables.get(owner)
        if not descriptor or not changed:
            continue
        indexes = [
            index for index in storage_indexes(descriptor.definition) if index.unique
        ]
        if not indexes:
            continue
        resulting = plan.installed_records.get(owner, {}) | changed
        for index in indexes:
            values = _indexed_values(resulting, index.fields)
            if len(values) <= 1:
                continue
            # jsonb_to_recordset uses the same native conversion as restore.
            # A NULL component is distinct in each project-declared unique index.
            cols = descriptor.records.c
            rows = (
                func.jsonb_to_recordset(bindparam("values", type_=JSONB))
                .table_valued(
                    *(
                        column(key, cols[key].type)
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
                        field=",".join(index.fields),
                        reference=next(other for other in ids if other != identity),
                        expected="record",
                        reason="uniqueConflict",
                    )
                    for identity in sorted(changed.keys() & set(ids))
                )
    return issues


def _indexed_values(rows: dict[str, Row], keys: tuple[str, ...]) -> list[Row]:
    values: list[Row] = []
    for identity, row in rows.items():
        fields = cast("Row", row["values"])
        if all(fields.get(key) is not None for key in keys):
            values.append({"record_id": identity} | {key: fields[key] for key in keys})
    return values
