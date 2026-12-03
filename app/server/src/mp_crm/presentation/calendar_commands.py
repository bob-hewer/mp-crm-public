"""Calendar movement/resize is a typed patch through the normal authorized writer."""

from uuid import UUID

from mp_crm.core.access.model_revision import require_model_revision
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_requests import RecordPatch
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.presentation.access import PresentationAccess
from mp_crm.presentation.calendar_values import calendar_patch
from mp_crm.presentation.requests import CalendarChange
from mp_crm.records.errors import fail_value
from mp_crm.records.models import RecordResult


class CalendarCommands:
    def __init__(
        self,
        uow: IUnitOfWork,
        access: PresentationAccess,
        commands: AuthorizedRecordCommands,
    ) -> None:
        self._uow = uow
        self._access = access
        self._commands = commands

    async def reschedule(
        self, actor_id: UUID, object_key: str, change: CalendarChange
    ) -> RecordResult:
        record_id, expected_version = change.record_id, change.expected_version
        model_revision = change.model_revision
        start, end_exclusive, all_day = (
            change.start,
            change.end_exclusive,
            change.all_day,
        )

        async def operation() -> RecordResult:
            decision, ui = await self._access.resolve(
                actor_id, object_key, "calendar", change.mapping
            )
            require_model_revision(decision, model_revision)
            if ui.calendar is None:
                fail_value("Calendar is disabled")
            values = calendar_patch(
                ui.calendar,
                decision.definition,
                start,
                end_exclusive,
                all_day=all_day,
                time_zone=change.time_zone,
            )
            if any(
                decision.definition.field(key).effective_editability != "editable"
                for key in values
            ):
                fail_value("Calendar mutation targets a non-editable field")
            return await self._commands.update(
                actor_id,
                object_key,
                record_id,
                RecordPatch(expected_version, model_revision, values, change.time_zone),
            )

        return await self._uow.execute(operation)
