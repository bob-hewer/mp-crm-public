"""Durable schedule/field-date deliveries; stale published versions stop naturally."""

import hashlib
from dataclasses import dataclass, replace
from datetime import UTC, datetime, timedelta, timezone
from typing import Literal
from uuid import UUID

from pydantic import (
    AwareDatetime,
    BaseModel,
    ConfigDict,
    Field,
    JsonValue,
    ValidationError,
)

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.core.execution.context import ExecutionContext
from mp_crm.core.execution.errors import ExecutionValidationError
from mp_crm.core.execution.i_job_handler import JobRecordScope
from mp_crm.core.execution.i_job_repository import IJobRepository
from mp_crm.core.execution.json_codec import canonical_json, json_object
from mp_crm.core.execution.models import JobRecord, JobRequest
from mp_crm.core.workflows.authority import require_publication_authority
from mp_crm.core.workflows.execution_models import PublishedWorkflow
from mp_crm.core.workflows.executions import validate_executable
from mp_crm.core.workflows.i_execution_repository import IWorkflowExecutionRepository
from mp_crm.core.workflows.record_outputs import WorkflowRecordOutputs
from mp_crm.core.workflows.run_starter import WorkflowRunStarter
from mp_crm.core.workflows.timer_models import (
    SCAN_SECONDS,
    SCAN_SIZE,
    TIMER_HANDLER,
    FieldDateSettings,
    ScheduleSettings,
    date_instant,
    date_request,
    next_schedule,
    scan_request,
    schedule_request,
)
from mp_crm.core.workflows.value_validation import operation_objects
from mp_crm.records.field_catalogue import readable_field, record_field_value


class TimerPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")
    version_id: UUID = Field(alias="versionId")
    kind: Literal["schedule", "scan", "field_date"]
    scheduled_at: AwareDatetime = Field(alias="scheduledAt")
    offset: int = Field(default=0, ge=0, strict=True)
    record_id: UUID | None = Field(default=None, alias="recordId")
    value: str | None = None
    initial: bool = True
    after_id: UUID | None = Field(default=None, alias="afterId")
    since: AwareDatetime | None = None
    through: AwareDatetime | None = None
    activation_generation: int = Field(
        default=0, alias="activationGeneration", ge=0, strict=True
    )


@dataclass(frozen=True)
class WorkflowTimerPorts:
    repository: IWorkflowExecutionRepository
    jobs: IJobRepository
    queries: AuthorizedRecordQueries
    starter: WorkflowRunStarter
    authorization: RecordAuthorization
    outputs: WorkflowRecordOutputs


class WorkflowTimerHandler:
    key = TIMER_HANDLER

    def __init__(self, ports: WorkflowTimerPorts) -> None:
        self._ports = ports

    def validate(self, payload: dict[str, object]) -> dict[str, object]:
        try:
            return TimerPayload.model_validate(payload).model_dump(
                mode="json", by_alias=True
            )
        except ValidationError:
            raise ExecutionValidationError from None

    async def record_scope(self, payload: dict[str, object]) -> JobRecordScope:
        parsed = TimerPayload.model_validate(self.validate(payload))
        version = await self._ports.repository.version(parsed.version_id)
        return JobRecordScope(operation_objects(version.definition), read=True)

    def recover_failure(self, job: JobRecord, code: str) -> JobRequest | None:
        if code not in {
            "handler_failed",
            "retryable_error",
            "timeout",
            "lease_expired",
        }:
            return None
        parsed = TimerPayload.model_validate(json_object(job.payload_json))
        if parsed.kind != "scan":
            return None
        # Keep the failed cursor/watermark. A restart cannot lose the interval
        # between the last successful page and eventual recovery. This enqueue
        # commits atomically with the terminal outcome; old versions self-stop.
        return JobRequest(
            TIMER_HANDLER,
            parsed.model_dump(mode="json", by_alias=True),
            job.context,
            idempotency_key=f"scan-recovery:{job.id}",
            run_at=datetime.now(UTC) + timedelta(seconds=SCAN_SECONDS),
        )

    async def execute(
        self, context: ExecutionContext, payload: dict[str, object]
    ) -> None:
        parsed = TimerPayload.model_validate(self.validate(payload))
        version = await self._ports.repository.version(parsed.version_id)
        current = await self._ports.repository.published(version.workflow_id)
        trigger = version.definition.trigger
        if (
            current.id != version.id
            or not current.enabled
            or current.activation_generation != parsed.activation_generation
        ):
            return
        version = replace(version, activation_generation=current.activation_generation)
        await require_publication_authority(
            self._ports.repository, version, context.effective_user_id
        )
        if parsed.kind == "schedule" and trigger.kind == "schedule":
            settings = ScheduleSettings.model_validate(trigger.config.get("timer"))
            if context.effective_user_id != settings.actor_id:
                raise ExecutionValidationError
            await self._start(
                version,
                settings.actor_id,
                payload,
                {"scheduledAt": parsed.scheduled_at.isoformat()},
            )
            if settings.interval_seconds is not None:
                await self._ports.jobs.enqueue(
                    schedule_request(
                        version,
                        next_schedule(
                            settings,
                            max(
                                datetime.now(UTC),
                                parsed.scheduled_at + timedelta(microseconds=1),
                            ),
                        ),
                    )
                )
            return
        if trigger.kind != "field_date":
            raise ExecutionValidationError
        settings = FieldDateSettings.model_validate(trigger.config.get("timer"))
        if context.effective_user_id != settings.actor_id or trigger.object_key is None:
            raise ExecutionValidationError
        if parsed.kind == "scan":
            await self._scan(version, parsed, settings)
            return
        if parsed.record_id is None:
            raise ExecutionValidationError
        record = await self._ports.queries.get(
            settings.actor_id, trigger.object_key, parsed.record_id
        )
        instant = date_instant(record_field_value(record, settings.field_key), settings)
        if instant is None or instant.isoformat() != parsed.value:
            return
        await self._start(
            version,
            settings.actor_id,
            payload,
            {
                "scheduledAt": parsed.scheduled_at.isoformat(),
                "objectKey": trigger.object_key,
                "recordId": str(record.id),
                "record": await self._ports.outputs.projected(
                    settings.actor_id, record
                ),
            },
        )

    async def _start(
        self,
        version: PublishedWorkflow,
        actor: UUID,
        payload: dict[str, object],
        inputs: dict[str, JsonValue],
    ) -> None:
        # Scan cursor evolution must not change existing schedule/date receipts.
        occurrence = {
            key: value
            for key, value in payload.items()
            if key
            not in {"initial", "afterId", "since", "through", "activationGeneration"}
        }
        fingerprint = hashlib.sha256(canonical_json(occurrence).encode()).hexdigest()
        key = f"timer:{fingerprint}"
        if await self._ports.repository.replay_receipt(actor, key) is None:
            validate_executable(version.definition.graph)
            await self._ports.starter.start(actor, version, key, fingerprint, inputs)

    async def _scan(
        self,
        version: PublishedWorkflow,
        payload: TimerPayload,
        settings: FieldDateSettings,
    ) -> None:
        object_key = version.definition.trigger.object_key
        if object_key is None:
            raise ExecutionValidationError
        now = datetime.now(UTC)
        lower = payload.since or payload.scheduled_at
        upper = (
            None
            if payload.initial
            else (
                payload.through
                or max(now, payload.scheduled_at) + timedelta(seconds=SCAN_SECONDS)
            )
        )
        decision = await self._ports.authorization.resolve(
            settings.actor_id, object_key
        )
        field = readable_field(decision.definition, settings.field_key)
        filters: list[dict[str, object]] | None = None
        # Virtual or explicitly non-filterable fields retain bounded projected
        # reconciliation; ordinary stored dates query only the unscanned interval.
        if not field.virtual and field.query_filter:
            offset = timedelta(seconds=settings.offset_seconds)
            zone = timezone(timedelta(minutes=settings.timezone_offset_minutes))
            filters = []
            for op, bound in (("gte", lower), ("lte", upper)):
                if bound is not None:
                    value = bound - offset
                    encoded = (
                        value.astimezone(zone).date().isoformat()
                        if field.type == "date"
                        else value.isoformat()
                    )
                    filters.append(
                        {"field": settings.field_key, "op": op, "value": encoded}
                    )
        rows = await self._ports.queries.scan(
            settings.actor_id,
            object_key,
            (settings.field_key,),
            limit=SCAN_SIZE,
            after_id=payload.after_id,
            filters=filters,
        )
        requests = tuple(
            request
            for record in rows
            if (
                request := date_request(
                    version, record.id, record_field_value(record, settings.field_key)
                )
            )
            is not None
            and request.run_at is not None
            and request.run_at >= lower
            and (upper is None or request.run_at <= upper)
        )
        if len(rows) == SCAN_SIZE:
            # Continuations are immediately runnable, independent of app/DB skew.
            next_request = replace(
                scan_request(
                    version,
                    payload.scheduled_at,
                    after_id=rows[-1].id,
                    initial=payload.initial,
                    since=lower,
                    through=upper,
                ),
                run_at=None,
            )
        else:
            next_request = scan_request(
                version,
                now + timedelta(seconds=SCAN_SECONDS),
                initial=False,
                # Revisit the lookahead interval: dates may enter it after this
                # page was read. Never move the persisted watermark into future.
                since=min(now, upper - timedelta(seconds=SCAN_SECONDS))
                if upper is not None
                else lower,
            )
        await self._ports.jobs.enqueue_many((*requests, next_request))
