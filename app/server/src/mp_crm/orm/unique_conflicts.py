"""Locate existing duplicate tuples during publication without exposing their values."""

from sqlalchemy import Connection, Subquery, func, select

from mp_crm.records.errors import UniqueSetDuplicateError
from mp_crm.records.storage import identity_table


def validate_unique_rows(
    connection: Connection, rows: Subquery, fields: tuple[str, ...]
) -> None:
    values = [rows.c[f"v{i}"] for i in range(len(fields))]
    deleted = func.count(identity_table.c.deleted_at)
    duplicates = (
        select((func.count() > deleted).label("active"), (deleted > 0).label("trash"))
        .select_from(rows.join(identity_table, identity_table.c.id == rows.c.record_id))
        .where(*(value.is_not(None) for value in values))
        .group_by(*values)
        .having(func.count() > 1)
        .subquery()
    )
    # Summarize all conflicting groups, including active and trashed records
    # sharing a single tuple. Unrelated records do not affect the diagnostic.
    active, trash = connection.execute(
        select(func.bool_or(duplicates.c.active), func.bool_or(duplicates.c.trash))
    ).one()
    if active or trash:
        raise UniqueSetDuplicateError(fields, active=bool(active), trashed=bool(trash))
