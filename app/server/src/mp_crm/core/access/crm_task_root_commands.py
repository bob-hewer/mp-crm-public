"""Read a CRM root and apply its outcomes through the CRM object's stage API."""

from uuid import UUID

from pydantic import Field, JsonValue

from mp_crm.core.access.administration import AdministrativeAuthorization
from mp_crm.core.access.booking_completion import BookingCompletion
from mp_crm.core.access.crm_task_roots import CrmTaskRoots, Outcome
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.model_revision import require_model_revision
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_requests import RecordPatch
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.pipelines.errors import PipelineRequirementsError
from mp_crm.pipelines.models import PipelineModel
from mp_crm.records.errors import fail_conflict, fail_not_found, fail_value
from mp_crm.relations.models import RecordReference


class RootState(PipelineModel):
    active: bool
    task_id: UUID | None = Field(alias="taskId")
    outcome: Outcome | None
    task_version: int | None = Field(alias="taskVersion")
    record_version: int = Field(alias="recordVersion")


class RootOutcomePatch(PipelineModel):
    expected_version: int = Field(ge=1, alias="expectedVersion")
    model_revision: str = Field(alias="modelRevision", min_length=1)
    outcome: Outcome
    inputs: dict[str, JsonValue] = Field(default_factory=dict, max_length=100)
    release_future_reservations: bool = Field(
        default=False, alias="releaseFutureReservations"
    )
    time_zone: str = Field(default="UTC", alias="timeZone")


class CrmTaskRootCommands:
    def __init__(
        self,
        uow: IUnitOfWork,
        roots: CrmTaskRoots,
        commands: AuthorizedRecordCommands,
        administration: AdministrativeAuthorization,
        bookings: BookingCompletion,
    ) -> None:
        self.uow, self.roots, self.commands, self.administration = (
            uow,
            roots,
            commands,
            administration,
        )
        self.bookings = bookings

    async def _state(self, actor: UUID, ref: RecordReference) -> RootState:
        decision = await self.roots.authorization.resolve(actor, ref.object_key)
        source = await self.roots.scope.require(decision, ref.record_id, "read")
        model = await self.roots.model(decision.definition, source)
        task_id = await self.roots.store.task_id(source.id)
        if model and not decision.field_readable(model.config.status_field):
            raise AccessDeniedError
        if task_id is None or model is None:
            return RootState(
                active=False,
                taskId=None,
                outcome=None,
                taskVersion=None,
                recordVersion=source.version,
            )
        task_decision = await self.roots.authorization.resolve(actor, "Task")
        task = await self.roots.scope.require(task_decision, task_id, "read")
        return RootState(
            active=True,
            taskId=task.id,
            outcome=model.outcome,
            taskVersion=task.version,
            recordVersion=source.version,
        )

    async def get(self, actor: UUID, ref: RecordReference) -> RootState:
        return await self.uow.execute(lambda: self._state(actor, ref), read=True)

    async def impact(self, actor: UUID, key: str) -> dict[str, int]:
        async def operation() -> dict[str, int]:
            await self.administration.require(actor, "settings", "update")
            return {"count": await self.roots.store.impact(key)}

        return await self.uow.execute(operation, read=True)

    async def outcome(
        self, actor: UUID, ref: RecordReference, change: RootOutcomePatch
    ) -> RootState:
        async def operation() -> RootState:
            decision = await self.roots.authorization.resolve(actor, ref.object_key)
            require_model_revision(decision, change.model_revision)
            source_ref = ref
            if ref.object_key == "Task":
                await self.roots.scope.require(decision, ref.record_id, "update")
                bound = await self.roots.store.source(ref.record_id)
                if bound is None:
                    fail_not_found("This task is not linked to a CRM record")
                source_ref = bound
            source_acl = await self.roots.authorization.resolve(
                actor, source_ref.object_key
            )
            await self.roots.scope.require(source_acl, source_ref.record_id, "read")
            record = await self.roots.scope.require(
                source_acl, source_ref.record_id, "update", lock=True
            )
            version = record.version
            if ref.object_key == "Task":
                task = await self.roots.scope.require(
                    decision, ref.record_id, "update", lock=True
                )
                version = task.version
            if version != change.expected_version:
                fail_conflict("The record changed before the outcome was applied")
            decision = source_acl
            model = await self.roots.model(decision.definition, record)
            if not model:
                fail_value("This record has no active root task")
            if not decision.field_readable(model.config.status_field):
                raise AccessDeniedError
            stage = await self.roots.target_stage(record, model, change.outcome)
            if change.release_future_reservations and (
                task_id := await self.roots.store.task_id(record.id)
            ):
                await self.bookings.confirm(
                    actor, task_id, requested=True, closing=change.outcome != "open"
                )
            try:
                await self.commands.update(
                    actor,
                    source_ref.object_key,
                    record.id,
                    RecordPatch(
                        record.version,
                        decision.model_revision,
                        {**change.inputs, model.config.status_field: stage.key},
                        change.time_zone,
                    ),
                )
            except PipelineRequirementsError as error:
                raise PipelineRequirementsError(
                    {
                        **error.details,
                        "objectKey": source_ref.object_key,
                        "recordId": str(record.id),
                    }
                ) from error
            return await self._state(actor, source_ref)

        return await self.uow.execute(operation)
