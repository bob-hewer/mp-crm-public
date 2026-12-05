"""Private bearer credentials reference the existing generic User table."""

from datetime import datetime
from uuid import UUID

from sqlalchemy import (
    CheckConstraint,
    Column,
    DateTime,
    ForeignKey,
    LargeBinary,
    MetaData,
    RowMapping,
    Select,
    Table,
    Text,
    Uuid,
    inspect,
    select,
    update,
)
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncConnection

from mp_crm.core.identity.errors import IdentitySchemaError
from mp_crm.core.identity.virtual_identity_models import ApiCredential
from mp_crm.orm.execution.observer import action_change
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.registry import Registry


def api_credential_table(user: Table) -> Table:
    return Table(
        "auth_api_credential",
        MetaData(),
        Column(
            "user_id",
            Uuid(as_uuid=True),
            ForeignKey(user.c.record_id, ondelete="RESTRICT"),
            primary_key=True,
        ),
        Column("token_digest", LargeBinary, nullable=False, unique=True),
        Column("prefix", Text, nullable=False),
        Column("created_at", DateTime(timezone=True), nullable=False),
        Column("revoked_at", DateTime(timezone=True)),
        CheckConstraint("octet_length(token_digest) = 32", name="ck_api_digest_length"),
    )


async def install_api_credentials(connection: AsyncConnection, user: Table) -> bool:
    table = api_credential_table(user)
    exists = await connection.run_sync(lambda sync: inspect(sync).has_table(table.name))
    if exists:
        columns = await connection.run_sync(
            lambda sync: {
                column["name"] for column in inspect(sync).get_columns(table.name)
            }
        )
        constraints = await connection.run_sync(
            lambda sync: inspect(sync).get_unique_constraints(table.name)
        )
        keys = await connection.run_sync(
            lambda sync: inspect(sync).get_foreign_keys(table.name)
        )
        primary = await connection.run_sync(
            lambda sync: inspect(sync).get_pk_constraint(table.name)[
                "constrained_columns"
            ]
        )
        if (
            columns != set(table.c.keys())
            or primary != ["user_id"]
            or not any(item["column_names"] == ["token_digest"] for item in constraints)
            or not any(
                item["constrained_columns"] == ["user_id"]
                and item["referred_table"] == user.name
                and item["referred_columns"] == ["record_id"]
                for item in keys
            )
        ):
            message = "API credential storage is incompatible"
            raise IdentitySchemaError(message)
        return False
    await connection.run_sync(lambda sync: table.metadata.create_all(sync))
    return True


class ApiCredentialRepository:
    def __init__(self, uow: SqlAlchemyUnitOfWork, registry: Registry) -> None:
        self._uow, self._registry = uow, registry
        self._user_table: Table | None = None
        self._credential_table: Table | None = None

    async def _table(self) -> Table:
        definition = await self._registry.get(self._uow.session, "User")
        user = await self._registry.table(self._uow.session, definition)
        if self._user_table is not user or self._credential_table is None:
            self._user_table = user
            self._credential_table = api_credential_table(user)
        return self._credential_table

    async def get(self, user_id: UUID) -> ApiCredential | None:
        table = await self._table()
        return await self._read(select(table).where(table.c.user_id == user_id))

    async def find(self, digest: bytes) -> ApiCredential | None:
        table = await self._table()
        return await self._read(select(table).where(table.c.token_digest == digest))

    async def get_many(self, user_ids: tuple[UUID, ...]) -> dict[UUID, ApiCredential]:
        if not user_ids:
            return {}
        table = await self._table()
        rows = (
            await self._uow.session.execute(
                select(table).where(table.c.user_id.in_(user_ids))
            )
        ).mappings()
        return {row["user_id"]: self._credential(row) for row in rows}

    async def _read(
        self, statement: Select[*tuple[object, ...]]
    ) -> ApiCredential | None:
        row = (await self._uow.session.execute(statement)).mappings().one_or_none()
        if row is None:
            return None
        return self._credential(row)

    @staticmethod
    def _credential(row: RowMapping) -> ApiCredential:
        return ApiCredential(
            row["user_id"],
            bytes(row["token_digest"]),
            str(row["prefix"]),
            row["created_at"],
            row["revoked_at"],
        )

    async def replace(self, credential: ApiCredential) -> None:
        table = await self._table()
        values = {
            "user_id": credential.user_id,
            "token_digest": credential.digest,
            "prefix": credential.prefix,
            "created_at": credential.created_at,
            "revoked_at": credential.revoked_at,
        }
        await self._uow.session.execute(
            insert(table)
            .values(**values)
            .on_conflict_do_update(index_elements=[table.c.user_id], set_=values)
        )
        action_change(
            self._uow.session,
            "identity.api_key_rotated",
            "User",
            credential.user_id,
            {},
        )

    async def revoke(self, user_id: UUID, now: datetime) -> None:
        table = await self._table()
        await self._uow.session.execute(
            update(table)
            .where(table.c.user_id == user_id, table.c.revoked_at.is_(None))
            .values(revoked_at=now)
        )
        action_change(
            self._uow.session, "identity.api_key_revoked", "User", user_id, {}
        )
