"""Only the current active user can read/update their private presentation state."""

from dataclasses import dataclass
from uuid import UUID

from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.operation_state import prepared_operation_state
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.contracts.value_shapes import is_integer
from mp_crm.core.execution.i_change_recorder import IChangeRecorder
from mp_crm.core.execution.task_notification_schedule import TaskNotificationScheduler
from mp_crm.core.identity.i_account_repository import IAccountRepository
from mp_crm.core.identity.user_state import blocked_at
from mp_crm.presentation.i_preference_repository import IPreferenceRepository
from mp_crm.presentation.i_view_queries import IViewQueries
from mp_crm.presentation.preference_scopes import merge_preferences
from mp_crm.presentation.preferences import (
    PreferenceState,
    prepare_preferences,
    validate_preferences,
)
from mp_crm.records.errors import fail_conflict, fail_value


@dataclass(frozen=True, slots=True)
class PreferencePorts:
    accounts: IAccountRepository
    repository: IPreferenceRepository
    timezone: IViewQueries
    journal: IChangeRecorder
    task_notifications: TaskNotificationScheduler


class UserPreferences:
    def __init__(self, uow: IUnitOfWork, ports: PreferencePorts) -> None:
        self._uow = uow
        self._ports = ports

    async def _active(self, actor_id: UUID, *, prepared_read: bool = False) -> None:
        prepared = prepared_operation_state()
        if prepared_read and prepared is not None:
            actor = prepared.accounts.get(actor_id)
            if (
                actor is None
                or actor.deleted_at is not None
                or blocked_at(actor) is not None
            ):
                raise AccessDeniedError
            return
        await self._ports.accounts.lock_administration()
        actor = await self._ports.accounts.get(actor_id)
        if (
            actor is None
            or actor.deleted_at is not None
            or blocked_at(actor) is not None
        ):
            raise AccessDeniedError

    async def get(self, actor_id: UUID) -> PreferenceState:
        async def operation() -> PreferenceState:
            await self._active(actor_id, prepared_read=True)
            state = await self._ports.repository.get(actor_id)
            return state if state.prepared else prepare_preferences(state)

        return await self._uow.execute(operation, read=True)

    async def replace(
        self, actor_id: UUID, expected_version: int, values: dict[str, object]
    ) -> PreferenceState:
        async def operation() -> PreferenceState:
            if (
                isinstance(expected_version, bool)
                or not is_integer(expected_version)
                or expected_version < 0
            ):
                fail_value("Invalid preference version")
            await self._active(actor_id)
            normalized = validate_preferences(
                merge_preferences(await self._ports.repository.defaults(), values)
            )
            await self._ports.timezone.validate_timezone(str(normalized["timeZone"]))
            await self._ports.repository.lock(actor_id)
            current = await self._ports.repository.get(actor_id)
            if current.version != expected_version:
                fail_conflict("UI preferences changed since read")
            if current.values == normalized:
                return current
            changed = PreferenceState(current.version + 1, normalized)
            await self._ports.repository.save(actor_id, changed)
            await self._ports.task_notifications.update_digest(
                actor_id, current.values, changed.values
            )
            keys = sorted(
                key
                for key, value in normalized.items()
                if current.values.get(key) != value
            )
            self._ports.journal.action(
                "ui.preferences.update",
                "User",
                actor_id,
                {"changedKeys": keys, "version": changed.version},
            )
            return changed

        return await self._uow.execute(operation)
