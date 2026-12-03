"Preferences persist by user identity and optimistic revision, never by browser state."

from __future__ import annotations

import json
from datetime import UTC, datetime
from typing import TYPE_CHECKING

from sqlalchemy import func, select
from sqlalchemy.dialects.postgresql import insert

from mp_crm.core.access.operation_state import prepared_operation_state
from mp_crm.orm.calculations.locking import is_read_operation
from mp_crm.orm.configuration.preference_defaults import preference_baseline
from mp_crm.orm.presentation.tables import preferences
from mp_crm.orm.unit_of_work import (
    SqlAlchemyUnitOfWork,  # noqa: TC001 - DI resolves constructor annotations
)
from mp_crm.presentation.preference_scopes import (
    effective_preferences,
    encode_preference_overrides,
)
from mp_crm.presentation.preferences import PreferenceState

if TYPE_CHECKING:
    from uuid import UUID

    from mp_crm.orm.presentation.prepared_preferences import PreparedPreferences

PREFERENCE_LOCK = 19795


def preference_lock_key(user_id: UUID) -> int:
    return int.from_bytes(user_id.bytes[:4], "big", signed=True)


class PreferenceRepository:
    def __init__(self, uow: SqlAlchemyUnitOfWork) -> None:
        self._uow = uow
        self._prepared: PreparedPreferences | None = None

    def configure_prepared(self, owner: PreparedPreferences) -> None:
        self._prepared = owner

    async def lock(self, user_id: UUID) -> None:
        key = preference_lock_key(user_id)
        await self._uow.session.execute(
            select(func.pg_advisory_xact_lock(PREFERENCE_LOCK, key))
        )

    async def defaults(self) -> dict[str, object]:
        _, baseline = await preference_baseline(self._uow.session)
        return baseline

    async def get(self, user_id: UUID) -> PreferenceState:
        if (
            self._prepared is not None
            and prepared_operation_state() is not None
            and is_read_operation(self._uow.session)
        ):
            return await self._prepared.get(user_id)
        row = (
            (
                await self._uow.session.execute(
                    select(preferences).where(preferences.c.user_id == user_id)
                )
            )
            .mappings()
            .one_or_none()
        )
        epoch, baseline = await preference_baseline(self._uow.session)
        if row is None:
            return PreferenceState(epoch, baseline)
        return PreferenceState(
            epoch + int(row["version"]),
            effective_preferences(json.loads(row["values_json"]), baseline),
        )

    async def save(self, user_id: UUID, state: PreferenceState) -> None:
        epoch, baseline = await preference_baseline(self._uow.session)
        statement = insert(preferences).values(
            user_id=user_id,
            version=state.version - epoch,
            values_json=json.dumps(
                encode_preference_overrides(state.values, baseline),
                sort_keys=True,
                ensure_ascii=False,
            ),
            updated_at=datetime.now(UTC),
        )
        await self._uow.session.execute(
            statement.on_conflict_do_update(
                index_elements=[preferences.c.user_id],
                set_={
                    "version": statement.excluded.version,
                    "values_json": statement.excluded.values_json,
                    "updated_at": statement.excluded.updated_at,
                },
            )
        )
        self.defer_publication(user_id)

    def defer_publication(self, user_id: UUID) -> None:
        if self._prepared is not None:
            owner = self._prepared

            async def publish() -> None:
                await owner.changed(user_id)

            self._uow.defer_after_success(publish)
