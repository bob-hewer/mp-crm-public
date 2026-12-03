"""Schedule publication and its initial delivery share the authoring transaction."""

from dataclasses import replace
from datetime import UTC, datetime
from uuid import UUID

from pydantic import ValidationError

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.execution.i_job_repository import IJobRepository
from mp_crm.core.identity.i_account_repository import IAccountRepository
from mp_crm.core.identity.user_state import blocked_at
from mp_crm.core.workflows.definition import Trigger
from mp_crm.core.workflows.execution_models import PublishedWorkflow
from mp_crm.core.workflows.timer_models import (
    FieldDateSettings,
    ScheduleSettings,
    next_schedule,
    scan_request,
    schedule_request,
)
from mp_crm.records.errors import fail_value
from mp_crm.records.field_catalogue import readable_field


def validate_timer_field(decision: RecordDecision, settings: FieldDateSettings) -> None:
    field = readable_field(decision.definition, settings.field_key)
    if field.type not in {"date", "datetime"} or not decision.field_readable(
        settings.field_key
    ):
        fail_value("Timer requires a readable date/datetime field")


class WorkflowTimerPlanner:
    def __init__(
        self,
        jobs: IJobRepository,
        authorization: RecordAuthorization,
        accounts: IAccountRepository,
    ) -> None:
        self._jobs = jobs
        self._authorization = authorization
        self._accounts = accounts

    async def validate(
        self, trigger: Trigger, *, publisher_id: UUID | None = None
    ) -> ScheduleSettings | FieldDateSettings | None:
        if trigger.kind not in {"schedule", "field_date"}:
            return None
        try:
            settings = (
                ScheduleSettings if trigger.kind == "schedule" else FieldDateSettings
            ).model_validate(trigger.config.get("timer"))
        except ValidationError:
            fail_value("Invalid timer configuration")
        if publisher_id is not None and settings.actor_id != publisher_id:
            fail_value("Timer principal must be the authenticated publisher")
        actor = await self._accounts.get(settings.actor_id)
        if (
            actor is None
            or actor.deleted_at is not None
            or blocked_at(actor) is not None
        ):
            fail_value("Timer requires an active execution account")
        if isinstance(settings, FieldDateSettings):
            if trigger.object_key is None:
                fail_value("Field date requires an object")
            decision = await self._authorization.resolve(
                settings.actor_id, trigger.object_key
            )
            validate_timer_field(decision, settings)
        return settings

    async def install(self, version: PublishedWorkflow) -> None:
        if not version.enabled:
            return
        trigger = version.definition.trigger
        settings = await self.validate(trigger)
        if settings is None:
            return
        if isinstance(settings, FieldDateSettings):
            # The publication scan is immediate. The queue timestamps immediate
            # jobs with its database clock, also used by the claim predicate.
            request = replace(scan_request(version, datetime.now(UTC)), run_at=None)
        else:
            request = schedule_request(
                version, next_schedule(settings, datetime.now(UTC))
            )
        await self._jobs.enqueue(request)
