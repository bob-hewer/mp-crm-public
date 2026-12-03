"""Runtime descriptor reuse preserves native SQL and fresh DDL construction."""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING

import pytest
from sqlalchemy import Table, select
from sqlalchemy.dialects.postgresql import dialect
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncSession, async_sessionmaker
from sqlalchemy.schema import CreateTable

from mp_crm.core.auth.policy import AuthenticationPolicy
from mp_crm.orm.access.tables import AccessTables, access_tables
from mp_crm.orm.auth.tables import AuthenticationTables, authentication_tables
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.definitions import parse_definition
from mp_crm.records.registry import Registry
from mp_crm.records.storage import objects_table, record_table
from tests.test_operation_sql_table_reuse_postgres import AccessProbe, SessionProbe

if TYPE_CHECKING:
    from mp_crm.records.models import ObjectDefinition
    from tests.test_operation_sql_table_reuse_postgres import Owner


class DescriptorRegistry(Registry):
    """Applied structural fixture; PostgreSQL tests exercise the real Registry."""

    def __init__(self) -> None:
        self.objects = {
            key: parse_definition(
                {
                    "formatVersion": 2,
                    "key": key,
                    "titleField": "name",
                    "fields": {"name": {"type": "short_text", "required": True}},
                }
            )
            for key in ("User", "Group", "Role")
        }
        self.tables = {
            key: record_table(definition) for key, definition in self.objects.items()
        }

    async def get(
        self, session: AsyncSession | AsyncConnection, key: str
    ) -> ObjectDefinition:
        del session
        return self.objects[key]

    async def table(self, session: AsyncSession, definition: ObjectDefinition) -> Table:
        del session
        assert definition is self.objects[definition.key]
        return self.tables[definition.key]


@pytest.mark.parametrize("owner", ["auth", "acl"])
def test_reused_runtime_descriptors_preserve_native_sql_and_keep_ddl_fresh(
    owner: Owner,
) -> None:
    async def scenario() -> None:
        registry = DescriptorRegistry()
        uow = SqlAlchemyUnitOfWork(async_sessionmaker(expire_on_commit=False))

        async def operation() -> None:
            if owner == "auth":
                repository = SessionProbe(uow, registry, AuthenticationPolicy())
                runtime = await repository.structures()
                first = authentication_tables(registry.tables["User"])
                second = authentication_tables(registry.tables["User"])
                assert isinstance(runtime, AuthenticationTables)
                pairs = (
                    (runtime.sessions, first.sessions, second.sessions),
                    (runtime.csrf, first.csrf, second.csrf),
                )
            else:
                repository = AccessProbe(uow, registry)
                runtime = await repository.structures()
                user, group, role = (
                    registry.tables[key] for key in ("User", "Group", "Role")
                )
                first = access_tables(user, group, role, objects_table)
                second = access_tables(user, group, role, objects_table)
                assert isinstance(runtime, AccessTables)
                pairs = (
                    (runtime.group_members, first.group_members, second.group_members),
                    (runtime.permissions, first.permissions, second.permissions),
                )
            for current, fresh, another in pairs:
                assert current is not fresh
                assert fresh is not another
                assert current.metadata is not fresh.metadata
                assert fresh.metadata is not another.metadata
                assert str(select(current).compile(dialect=dialect())) == str(
                    select(fresh).compile(dialect=dialect())
                )
                assert str(CreateTable(current).compile(dialect=dialect())) == str(
                    CreateTable(fresh).compile(dialect=dialect())
                )

        await uow.execute(operation)

    asyncio.run(scenario())
