"""PostgreSQL field coordination shared across API processes."""

import json
from datetime import datetime
from typing import cast
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncSession
from sqlalchemy.sql.elements import TextClause

from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.field_editing import (
    FieldAddress,
    FieldEditor,
    FieldEditState,
    IFieldEditingRepository,
)

_RELEASE_KEY = "mp_crm_field_releases"


def _coordination_sql(statement: str) -> TextClause:
    # This module only reads/writes private editor state and sends notifications.
    # Its textual SQL never changes record identities or stored field values.
    return text(statement).execution_options(mp_crm_preserves_record_rows=True)


async def _notify_field(session: AsyncSession, address: FieldAddress) -> None:
    await session.execute(
        _coordination_sql("SELECT pg_notify('mp_crm_live', :payload)"),
        {
            "payload": json.dumps(
                {
                    "type": "fields.changed",
                    "fields": [
                        {
                            "objectKey": address.object_key,
                            "recordId": str(address.record_id),
                            "fieldKey": address.field_key,
                        }
                    ],
                }
            )
        },
    )


def discard_field_releases(session: AsyncSession) -> None:
    session.info.pop(_RELEASE_KEY, None)


async def flush_field_releases(session: AsyncSession) -> None:
    """The existing execution UoW flushes values before these saved-editor releases."""
    pending = cast("dict[str, FieldAddress]", session.info.pop(_RELEASE_KEY, {}))
    for address in pending.values():
        await _notify_field(session, address)


async def install_field_editing(connection: AsyncConnection) -> None:
    await connection.execute(
        _coordination_sql("""
        CREATE TABLE IF NOT EXISTS mp_field_editing (
            address text PRIMARY KEY,
            object_key varchar(63) NOT NULL,
            record_id uuid NOT NULL,
            field_key varchar(63) NOT NULL,
            state jsonb NOT NULL DEFAULT '{}'
        )
    """)
    )


def decode_state(value: object) -> FieldEditState:
    data = cast("dict[str, object]", value)
    editors = cast("dict[str, dict[str, object]]", data.get("editors", {}))
    return FieldEditState(
        generation=int(cast("int", data.get("generation", 0))),
        ordinal=int(cast("int", data.get("ordinal", 0))),
        exclusive=cast("str | None", data.get("exclusive")),
        revoked={
            key: datetime.fromisoformat(str(expiry))
            for key, expiry in cast(
                "dict[str, object]", data.get("revoked", {})
            ).items()
        },
        editors={
            token: FieldEditor(
                UUID(str(row["actor"])),
                str(row["label"]),
                UUID(str(row["connection"])),
                int(cast("int", row["ordinal"])),
                datetime.fromisoformat(str(row["expires"])),
            )
            for token, row in editors.items()
        },
    )


class FieldEditingRepository(IFieldEditingRepository):
    def __init__(self, uow: SqlAlchemyUnitOfWork) -> None:
        self._uow = uow

    async def read(self, address: FieldAddress) -> FieldEditState:
        value = await self._uow.session.scalar(
            _coordination_sql(
                "SELECT state FROM mp_field_editing WHERE address=:address"
            ),
            {"address": address.key},
        )
        return FieldEditState() if value is None else decode_state(value)

    async def read_many(
        self, addresses: tuple[FieldAddress, ...]
    ) -> dict[str, FieldEditState]:
        if not addresses:
            return {}
        rows = await self._uow.session.execute(
            _coordination_sql(
                "SELECT address, state FROM mp_field_editing "
                "WHERE address = ANY(:addresses)"
            ),
            {"addresses": [address.key for address in addresses]},
        )
        return {str(row[0]): decode_state(row[1]) for row in rows}

    async def lock(self, address: FieldAddress) -> FieldEditState:
        params = {
            "address": address.key,
            "object": address.object_key,
            "record": address.record_id,
            "field": address.field_key,
        }
        await self._uow.session.execute(
            _coordination_sql("""
            INSERT INTO mp_field_editing(address, object_key, record_id, field_key)
            VALUES (:address, :object, :record, :field) ON CONFLICT DO NOTHING
        """),
            params,
        )
        value = await self._uow.session.scalar(
            _coordination_sql(
                "SELECT state FROM mp_field_editing WHERE address=:address FOR UPDATE"
            ),
            params,
        )
        return decode_state(value)

    async def lock_many(
        self, addresses: tuple[FieldAddress, ...]
    ) -> dict[str, FieldEditState]:
        ordered = sorted(
            {item.key: item for item in addresses}.values(), key=lambda a: a.key
        )
        result: dict[str, FieldEditState] = {}
        for start in range(0, len(ordered), 100):
            batch = ordered[start : start + 100]
            params = {
                "addresses": [item.key for item in batch],
                "objects": [item.object_key for item in batch],
                "records": [item.record_id for item in batch],
                "fields": [item.field_key for item in batch],
            }
            await self._uow.session.execute(
                _coordination_sql("""
                    INSERT INTO mp_field_editing
                        (address, object_key, record_id, field_key)
                    SELECT * FROM unnest(
                        CAST(:addresses AS text[]), CAST(:objects AS varchar[]),
                        CAST(:records AS uuid[]), CAST(:fields AS varchar[])
                    ) AS requested(address, object_key, record_id, field_key)
                    ORDER BY address ON CONFLICT DO NOTHING
                """),
                params,
            )
            rows = await self._uow.session.execute(
                _coordination_sql("""
                    SELECT address, state FROM mp_field_editing
                    WHERE address = ANY(:addresses) ORDER BY address FOR UPDATE
                """),
                {"addresses": params["addresses"]},
            )
            result.update((str(row[0]), decode_state(row[1])) for row in rows)
        return result

    async def save(
        self,
        address: FieldAddress,
        state: FieldEditState,
        *,
        notify: bool = True,
        defer_notify: bool = False,
    ) -> None:
        if notify:
            state.generation += 1
        data = {
            "generation": state.generation,
            "ordinal": state.ordinal,
            "exclusive": state.exclusive,
            "revoked": {
                key: expiry.isoformat() for key, expiry in state.revoked.items()
            },
            "editors": {
                token: {
                    "actor": str(row.actor_id),
                    "label": row.label,
                    "connection": str(row.connection),
                    "ordinal": row.ordinal,
                    "expires": row.expires.isoformat(),
                }
                for token, row in state.editors.items()
            },
        }
        await self._uow.session.execute(
            _coordination_sql(
                "UPDATE mp_field_editing SET state=CAST(:state AS jsonb) "
                "WHERE address=:address"
            ),
            {"address": address.key, "state": json.dumps(data)},
        )
        if not notify:
            return
        if defer_notify:
            pending = cast(
                "dict[str, FieldAddress]",
                self._uow.session.info.setdefault(_RELEASE_KEY, {}),
            )
            pending[address.key] = address
        else:
            await _notify_field(self._uow.session, address)

    async def addresses(self, connection: UUID) -> tuple[FieldAddress, ...]:
        rows = (
            (
                await self._uow.session.execute(
                    _coordination_sql("""
            SELECT object_key, record_id, field_key FROM mp_field_editing
            WHERE EXISTS (
                SELECT 1 FROM jsonb_each(state->'editors') e
                WHERE e.value->>'connection'=:connection
            ) ORDER BY address
        """),
                    {"connection": str(connection)},
                )
            )
            .mappings()
            .all()
        )
        return tuple(
            FieldAddress(
                str(row["object_key"]), row["record_id"], str(row["field_key"])
            )
            for row in rows
        )
