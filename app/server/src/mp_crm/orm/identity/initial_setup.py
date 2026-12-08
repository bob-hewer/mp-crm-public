"""Deployment-owned singleton for first administrator registration."""

from sqlalchemy import (
    Boolean,
    CheckConstraint,
    Column,
    MetaData,
    Table,
    func,
    inspect,
    select,
    text,
    update,
)
from sqlalchemy.ext.asyncio import AsyncConnection

from mp_crm.core.identity.errors import IdentitySchemaError
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork

_state = Table(
    "mp_initial_setup",
    MetaData(),
    Column("singleton", Boolean, primary_key=True),
    Column("pending", Boolean, nullable=False),
    CheckConstraint("singleton", name="ck_initial_setup_singleton"),
)


async def install_initial_setup(connection: AsyncConnection, *, fresh: bool) -> None:
    """Install on the caller's deployment transaction, preserving prior decisions."""
    if await connection.run_sync(lambda sync: inspect(sync).has_table(_state.name)):
        rows = (await connection.execute(select(_state))).all()
        if len(rows) != 1 or rows[0].singleton is not True:
            message = "Initial administrator setup state is damaged"
            raise IdentitySchemaError(message)
        columns = await connection.run_sync(
            lambda sync: {
                column["name"] for column in inspect(sync).get_columns(_state.name)
            }
        )
        # Earlier development images stored credentials for initial setup. Keep
        # the registration state when adopting that table on a version transition.
        if columns & {"code_digest", "expires_at"}:
            await connection.execute(
                text("""
                ALTER TABLE mp_initial_setup
                    DROP COLUMN IF EXISTS code_digest,
                    DROP COLUMN IF EXISTS expires_at
            """)
            )
        return
    await connection.run_sync(_state.create)
    await connection.execute(_state.insert().values(singleton=True, pending=fresh))


class InitialSetupRepository:
    def __init__(self, uow: SqlAlchemyUnitOfWork) -> None:
        self._uow = uow

    async def is_pending(self) -> bool:
        session = self._uow.session
        # Older deployments without an initial setup decision stay closed.
        if await session.scalar(select(func.to_regclass(_state.name))) is None:
            return False
        return (
            await session.scalar(
                select(_state.c.pending).where(_state.c.singleton.is_(True))
            )
            is True
        )

    async def complete(self) -> None:
        await self._uow.session.execute(update(_state).values(pending=False))
