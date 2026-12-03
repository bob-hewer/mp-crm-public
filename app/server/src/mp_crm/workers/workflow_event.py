"""Start a pinned workflow from a committed record occurrence."""

import hashlib
from dataclasses import dataclass, replace
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, JsonValue, ValidationError

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.record_event_visibility import (
    DeletedVisibility,
    require_record_event_visibility,
)
from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.core.execution.context import ExecutionContext, execution_context
from mp_crm.core.execution.errors import ExecutionValidationError
from mp_crm.core.execution.i_job_handler import JobRecordScope
from mp_crm.core.execution.json_codec import canonical_json
from mp_crm.core.identity.virtual_identity_models import SYSTEM_USER_ID
from mp_crm.core.workflows.authority import require_publication_authority
from mp_crm.core.workflows.event_deliveries import (
    EVENT_HANDLER,
    EVENT_KINDS,
    pipeline_event_key,
)
from mp_crm.core.workflows.executions import validate_executable
from mp_crm.core.workflows.i_execution_repository import IWorkflowExecutionRepository
from mp_crm.core.workflows.record_outputs import WorkflowRecordOutputs
from mp_crm.core.workflows.run_starter import WorkflowRunStarter
from mp_crm.core.workflows.value_validation import operation_objects
from mp_crm.records.reader import RecordReader


class EventPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")
    version_id: UUID = Field(alias="versionId")
    event: dict[str, JsonValue]
    record: dict[str, JsonValue] | None = None
    deleted_visibility: list[DeletedVisibility] = Field(
        default_factory=list[DeletedVisibility], alias="deletedVisibility"
    )
    deleted_records: dict[str, list[str]] = Field(
        default_factory=dict[str, list[str]], alias="deletedRecords"
    )


@dataclass(frozen=True)
class WorkflowEventPorts:
    repository: IWorkflowExecutionRepository
    starter: WorkflowRunStarter
    authorization: RecordAuthorization
    queries: AuthorizedRecordQueries
    reader: RecordReader
    outputs: WorkflowRecordOutputs


class WorkflowEventHandler:
    key = EVENT_HANDLER

    def __init__(self, ports: WorkflowEventPorts) -> None:
        self._repository = ports.repository
        self._starter = ports.starter
        self._authorization = ports.authorization
        self._queries = ports.queries
        self._reader = ports.reader
        self._outputs = ports.outputs

    def validate(self, payload: dict[str, object]) -> dict[str, object]:
        try:
            return EventPayload.model_validate(payload).model_dump(
                mode="json", by_alias=True, exclude_unset=True
            )
        except ValidationError:
            raise ExecutionValidationError from None

    async def record_scope(self, payload: dict[str, object]) -> JobRecordScope:
        parsed = EventPayload.model_validate(self.validate(payload))
        version = await self._repository.version(parsed.version_id)
        roots = operation_objects(version.definition)
        if roots is not None:
            roots |= frozenset(parsed.deleted_records)
        return JobRecordScope(roots, read=True)

    async def execute(
        self, context: ExecutionContext, payload: dict[str, object]
    ) -> None:
        parsed = EventPayload.model_validate(self.validate(payload))
        actor = context.effective_user_id
        if actor is None:
            raise ExecutionValidationError
        version = await self._repository.version(parsed.version_id)
        await require_publication_authority(self._repository, version, actor)
        event = parsed.event
        kind = EVENT_KINDS.get(str(event.get("type")))
        object_key = str(event.get("objectKey"))
        if (
            version.definition.trigger.kind != kind
            or version.definition.trigger.object_key != object_key
        ):
            raise ExecutionValidationError
        decision = await self._authorization.resolve(actor, object_key)
        decision.require("read")
        if (kind == "purge" or context.actor_user_id == SYSTEM_USER_ID) and event.get(
            "recordId"
        ):
            await require_record_event_visibility(
                self._authorization,
                self._reader,
                actor,
                event,
                parsed.deleted_records,
                parsed.deleted_visibility,
            )
        key = f"workflow-event:{version.id}:{event.get('eventId')}"
        pipeline_scope = event.get("pipelineScope")
        if kind == "pipeline_transition" and is_string_object(pipeline_scope):
            key = pipeline_event_key(
                version.id,
                UUID(str(event.get("eventId"))),
                str(pipeline_scope["kind"]),
                str(pipeline_scope["id"]),
            )
        fingerprint = hashlib.sha256(canonical_json(payload).encode()).hexdigest()
        replay = await self._repository.replay_receipt(actor, key)
        if replay is not None:
            if replay.request_hash != fingerprint:
                raise ExecutionValidationError
            return
        await self._require_row_visibility(context, kind, event)
        validate_executable(version.definition.graph)
        await self._starter.start(
            actor,
            version,
            key,
            fingerprint,
            {
                "event": event,
                "objectKey": object_key,
                "recordId": event.get("recordId"),
                "recordVersion": event.get("recordVersion", event.get("version")),
                **(
                    {
                        "record": await self._outputs.event_input(
                            actor, object_key, parsed.record, version.definition.graph
                        )
                    }
                    if parsed.record is not None
                    else {}
                ),
            },
        )

    async def _require_row_visibility(
        self, context: ExecutionContext, kind: str | None, event: dict[str, JsonValue]
    ) -> None:
        if (
            kind == "purge"
            or context.actor_user_id == SYSTEM_USER_ID
            or not event.get("recordId")
        ):
            return
        actor = context.effective_user_id
        if actor is None:
            raise ExecutionValidationError
        object_key = str(event["objectKey"])
        record_id = UUID(str(event["recordId"]))
        if kind == "delete" and event.get("lifecycle") != "trash":
            if not await self._repository.legacy_physical_delete(
                UUID(str(event["eventId"])), object_key, record_id, event
            ):
                raise ExecutionValidationError
            return
        with execution_context(replace(context, suppress_automation=True)):
            await self._queries.get(
                actor, object_key, record_id, trash=kind == "delete"
            )
