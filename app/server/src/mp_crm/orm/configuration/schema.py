"""Explicit versioned installation; never called by an ordinary HTTP read."""

from __future__ import annotations

from typing import TYPE_CHECKING

from sqlalchemy import Connection, func, inspect, select

from mp_crm.core.configuration.errors import ConfigurationUnavailableError
from mp_crm.orm.configuration.field_retirements import install_field_retirements
from mp_crm.orm.configuration.phone_defaults import install_phone_defaults
from mp_crm.orm.configuration.preference_defaults import install_instance_preferences
from mp_crm.orm.configuration.tables import LOCK, METADATA, REVISION, marker, resources

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncConnection


def _verify(connection: Connection) -> None:
    inspector = inspect(connection)
    for table in METADATA.sorted_tables:
        columns = {item["name"] for item in inspector.get_columns(table.name)}
        key = set(inspector.get_pk_constraint(table.name)["constrained_columns"])
        if columns != set(table.c.keys()) or key != {"singleton"}:
            raise ConfigurationUnavailableError
    # The revision marker identifies the installation; unknown tables are not adopted.


class ConfigurationSchema:
    @staticmethod
    async def install(connection: AsyncConnection) -> bool:
        await connection.execute(select(func.pg_advisory_xact_lock(LOCK)))
        await install_phone_defaults(connection)
        await install_field_retirements(connection)
        await install_instance_preferences(connection)
        names = set(
            await connection.run_sync(lambda sync: inspect(sync).get_table_names())
        )
        present = names & set(METADATA.tables)
        if present:
            if present != set(METADATA.tables):
                raise ConfigurationUnavailableError
            values = tuple(
                (
                    await connection.execute(
                        select(marker.c.revision).where(marker.c.singleton == 1)
                    )
                ).scalars()
            )
            if values != (REVISION,):
                raise ConfigurationUnavailableError
            await connection.run_sync(_verify)
            if (
                await connection.execute(select(resources.c.singleton))
            ).scalars().all() != [1]:
                raise ConfigurationUnavailableError
            return False
        await connection.run_sync(
            lambda sync: METADATA.create_all(sync, checkfirst=False)
        )
        await connection.execute(marker.insert().values(singleton=1, revision=REVISION))
        await connection.execute(
            resources.insert().values(
                singleton=1,
                navigation_json="null",
                translations_json="{}",
                catalogs_json="[]",
            )
        )
        return True
