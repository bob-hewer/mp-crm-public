"""The configuration owner's one global phone-default resource."""

from collections.abc import Collection
from dataclasses import replace

from sqlalchemy import (
    CheckConstraint,
    Column,
    Integer,
    MetaData,
    String,
    Table,
    select,
    update,
)
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncSession

from mp_crm.fields.phone_defaults import PhoneDefaultsState, server_phone_defaults
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.errors import fail_conflict
from mp_crm.records.models import ObjectDefinition

PHONE_DEFAULTS_METADATA = MetaData()
phone_defaults = Table(
    "mp_phone_defaults",
    PHONE_DEFAULTS_METADATA,
    Column("singleton", Integer, primary_key=True),
    Column("revision", Integer, nullable=False),
    Column("default_country", String(2)),
    Column("display_format", String(20), nullable=False),
    Column("detected_country", String(2)),
    Column("time_zone", String(100), nullable=False),
    CheckConstraint("singleton = 1", name="ck_phone_defaults_singleton"),
)


async def install_phone_defaults(connection: AsyncConnection) -> None:
    await connection.run_sync(PHONE_DEFAULTS_METADATA.create_all)
    if await connection.scalar(select(phone_defaults.c.singleton)) is None:
        time_zone, country = server_phone_defaults()
        await connection.execute(
            phone_defaults.insert().values(
                singleton=1,
                revision=1,
                default_country=country,
                display_format="national",
                detected_country=country,
                time_zone=time_zone,
            )
        )


class PhoneDefaultsStore:
    def __init__(self, uow: SqlAlchemyUnitOfWork) -> None:
        self.uow = uow

    async def get(self) -> PhoneDefaultsState:
        row = (await self.uow.session.execute(select(phone_defaults))).one()
        return PhoneDefaultsState(
            row.revision,
            row.default_country,
            row.display_format,
            row.detected_country,
            row.time_zone,
        )

    async def save(
        self, revision: int, country: str | None, display_format: str
    ) -> PhoneDefaultsState:
        statement = (
            update(phone_defaults)
            .where(
                phone_defaults.c.singleton == 1, phone_defaults.c.revision == revision
            )
            .values(
                revision=revision + 1,
                default_country=country,
                display_format=display_format,
            )
            .returning(phone_defaults.c.singleton)
        )
        if await self.uow.session.scalar(statement) is None:
            fail_conflict("Phone defaults changed; reload before saving")
        return await self.get()


async def with_phone_defaults(
    session: AsyncSession, definition: ObjectDefinition, keys: Collection[str]
) -> ObjectDefinition:
    selected = {
        field.key
        for field in definition.fields
        if field.type in {"phone", "multi_phone"}
        and field.key in keys
        and field.config.get("defaultCountry") is None
    }
    if not selected:
        return definition
    country = await session.scalar(select(phone_defaults.c.default_country))
    if country is None:
        return definition
    return replace(
        definition,
        fields=tuple(
            replace(field, config={**field.config, "defaultCountry": country})
            if field.key in selected
            else field
            for field in definition.fields
        ),
    )
