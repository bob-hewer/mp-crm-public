"""Explicit idempotent installation of owned presentation tables."""

from __future__ import annotations

from typing import TYPE_CHECKING

from sqlalchemy import CheckConstraint, func, inspect, select

from mp_crm.orm.presentation.tables import (
    LOCK,
    METADATA,
    REVISION,
    marker,
)
from mp_crm.records.errors import fail_definition

if TYPE_CHECKING:
    from sqlalchemy import Connection
    from sqlalchemy.ext.asyncio import AsyncConnection


def _verify(connection: Connection) -> None:
    inspector = inspect(connection)
    for table in METADATA.sorted_tables:
        if {column["name"] for column in inspector.get_columns(table.name)} != set(
            table.c.keys()
        ):
            fail_definition("Presentation storage columns are incompatible")
        actual_pk = set(inspector.get_pk_constraint(table.name)["constrained_columns"])
        if actual_pk != {column.name for column in table.primary_key}:
            fail_definition("Presentation storage key is incompatible")
        actual_checks = {
            item["name"] for item in inspector.get_check_constraints(table.name)
        }
        expected_checks = {
            item.name for item in table.constraints if isinstance(item, CheckConstraint)
        }
        if not expected_checks <= actual_checks:
            fail_definition("Presentation storage checks are missing")
        actual_fk = {
            (
                tuple(item["constrained_columns"]),
                item["referred_table"],
                tuple(item["referred_columns"]),
            )
            for item in inspector.get_foreign_keys(table.name)
        }
        for key in table.foreign_key_constraints:
            expected = (
                tuple(element.parent.name for element in key.elements),
                next(iter(key.elements)).column.table.name,
                tuple(element.column.name for element in key.elements),
            )
            if expected not in actual_fk:
                fail_definition("Presentation storage foreign key is missing")


class PresentationSchema:
    @staticmethod
    async def install(connection: AsyncConnection) -> bool:
        await connection.execute(select(func.pg_advisory_xact_lock(LOCK)))
        existing = set(
            await connection.run_sync(lambda sync: inspect(sync).get_table_names())
        )
        owned = set(METADATA.tables)
        present = existing & owned
        if present:
            if marker.name not in present:
                fail_definition(
                    "Partial presentation schema; explicit repair is required"
                )
            revisions = tuple(
                (
                    await connection.execute(
                        select(marker.c.revision).where(marker.c.singleton == 1)
                    )
                ).scalars()
            )
            if present != owned or revisions != (REVISION,):
                fail_definition("Unsupported presentation schema revision")
            await connection.run_sync(_verify)
            return False
        await connection.run_sync(
            lambda sync: METADATA.create_all(sync, checkfirst=False)
        )
        await connection.execute(marker.insert().values(singleton=1, revision=REVISION))
        return True
