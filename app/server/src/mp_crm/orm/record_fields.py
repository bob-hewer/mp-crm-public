"""Resolve scalar record fields to their existing physical or identity columns."""

from typing import cast as type_cast

from sqlalchemy import String, cast
from sqlalchemy.sql.elements import ColumnElement
from sqlalchemy.sql.selectable import FromClause

from mp_crm.records.field_catalogue import RECORD_ID_FIELD, UUID_ENVELOPE_KEYS
from mp_crm.records.storage import identity_table

_ENVELOPE_COLUMNS = {
    RECORD_ID_FIELD: "id",
    "createdAt": "created_at",
    "updatedAt": "updated_at",
    "createdBy": "created_by_user_id",
    "updatedBy": "updated_by_user_id",
}


def record_field_column(
    table: FromClause, key: str, *, identity: FromClause = identity_table
) -> ColumnElement[object]:
    if key in table.c:
        return type_cast("ColumnElement[object]", table.c[key])
    name = _ENVELOPE_COLUMNS.get(key)
    column = identity.c[name] if name is not None else table.c[key]
    return type_cast(
        "ColumnElement[object]",
        cast(column, String) if key in UUID_ENVELOPE_KEYS else column,
    )
