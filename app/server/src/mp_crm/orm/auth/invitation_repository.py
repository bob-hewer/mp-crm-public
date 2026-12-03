"""Invitation secrets are stored as digests inside the shared UoW."""

from datetime import datetime
from typing import TYPE_CHECKING, Literal, cast

from sqlalchemy import Table, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.engine import RowMapping

from mp_crm.core.identity.invitations import Invitation
from mp_crm.orm.auth.tables import AuthenticationTables, authentication_tables
from mp_crm.orm.execution.observer import action_change
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.registry import Registry

if TYPE_CHECKING:
    from uuid import UUID


class InvitationRepository:
    def __init__(self, uow: SqlAlchemyUnitOfWork, registry: Registry) -> None:
        self._uow, self._registry = uow, registry

    async def _table(
        self, purpose: Literal["registration", "password_reset"] = "registration"
    ) -> "Table":
        session = self._uow.session
        definition = await self._registry.get(session, "User")
        user = await self._registry.table(session, definition)
        cached = user.info.get("mp_crm_auth_query_tables")
        if isinstance(cached, AuthenticationTables):
            tables = cached
        else:
            tables = authentication_tables(user)
            # Share the existing SessionRepository descriptor owner; no values
            # are cached and DDL continues to construct independent tables.
            user.info["mp_crm_auth_query_tables"] = tables
        return (
            tables.invitations if purpose == "registration" else tables.password_resets
        )

    async def insert(self, invitation: Invitation) -> None:
        table = await self._table(invitation.purpose)
        statement = insert(table).values(
            user_id=invitation.user_id,
            token_hash=invitation.token_hash,
            created_at=invitation.created_at,
            expires_at=invitation.expires_at,
            consumed_at=None,
        )
        if invitation.purpose == "password_reset":
            statement = statement.values(
                credential_version=invitation.credential_version
            )
        else:
            statement = statement.values(encrypted_token=invitation.encrypted_token)
        statement = statement.on_conflict_do_update(
            index_elements=[table.c.user_id],
            set_={
                column.name: statement.excluded[column.name]
                for column in table.c
                if column.name != "user_id"
            },
        )
        await self._uow.session.execute(statement)
        action_change(
            self._uow.session,
            "auth.invite"
            if invitation.purpose == "registration"
            else "auth.password_reset_link",
            "User",
            invitation.user_id,
            {"expiresAt": invitation.expires_at.isoformat()},
        )

    async def get(
        self,
        token_hash: bytes,
        *,
        purpose: Literal["registration", "password_reset"] = "registration",
    ) -> Invitation | None:
        table = await self._table(purpose)
        row = (
            (
                await self._uow.session.execute(
                    select(table)
                    .where(
                        table.c.token_hash == token_hash,
                    )
                    .with_for_update()
                )
            )
            .mappings()
            .first()
        )
        if row is None:
            return None
        return self._invitation(row, purpose)

    async def for_user(self, user_id: "UUID") -> Invitation | None:
        table = await self._table()
        row = (
            (
                await self._uow.session.execute(
                    select(table).where(table.c.user_id == user_id).with_for_update()
                )
            )
            .mappings()
            .first()
        )
        return None if row is None else self._invitation(row, "registration")

    @staticmethod
    def _invitation(
        row: RowMapping, purpose: Literal["registration", "password_reset"]
    ) -> Invitation:
        return Invitation(
            cast("UUID", row["user_id"]),
            bytes(row["token_hash"]),
            cast("datetime", row["created_at"]),
            cast("datetime", row["expires_at"]),
            cast("datetime | None", row["consumed_at"]),
            purpose,
            cast("int", row["credential_version"])
            if purpose == "password_reset"
            else None,
            bytes(row["encrypted_token"])
            if purpose == "registration" and row["encrypted_token"] is not None
            else None,
        )

    async def consume(
        self,
        token_hash: bytes,
        now: datetime,
        *,
        purpose: Literal["registration", "password_reset"] = "registration",
    ) -> None:
        table = await self._table(purpose)
        values: dict[str, object] = {"consumed_at": now}
        if purpose == "registration":
            values["encrypted_token"] = None
        await self._uow.session.execute(
            update(table)
            .where(
                table.c.token_hash == token_hash,
            )
            .values(**values)
        )
