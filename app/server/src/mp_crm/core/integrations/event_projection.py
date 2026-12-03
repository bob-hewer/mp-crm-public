"""Current record ACL is evaluated both before enqueue and immediately before I/O."""

from uuid import UUID

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.record_event_visibility import (
    DeletedRecordWitnesses,
    project_event_visibility,
    require_record_event_visibility,
    retention_event_visibility,
)
from mp_crm.core.contracts.value_shapes import is_object_array
from mp_crm.core.execution.context import ExecutionContext
from mp_crm.core.integrations.models import WebhookJob
from mp_crm.records.field_catalogue import readable_fields
from mp_crm.records.reader import RecordReader


class IntegrationEventProjection:
    def __init__(
        self, authorization: RecordAuthorization, reader: RecordReader
    ) -> None:
        self._authorization = authorization
        self._reader = reader

    async def visibility_proof(
        self, actor: UUID, job: WebhookJob, context: ExecutionContext
    ) -> DeletedRecordWitnesses:
        visibility = await retention_event_visibility(
            self._authorization,
            self._reader,
            actor,
            job.event,
            context,
            (job.deleted_records, job.deleted_visibility),
        )
        return await project_event_visibility(
            self._authorization,
            actor,
            job.event,
            visibility,
        )

    async def project(self, actor: UUID, job: WebhookJob) -> dict[str, object]:
        event = job.event
        decision = await require_record_event_visibility(
            self._authorization,
            self._reader,
            actor,
            event,
            job.deleted_records,
            job.deleted_visibility,
        )
        result = dict(event)
        fields = event.get("changedFields", [])
        if is_object_array(fields):
            known = {field.key for field in readable_fields(decision.definition)}
            result["changedFields"] = [
                field
                for field in fields
                if isinstance(field, str)
                and field in known
                and decision.field_readable(field)
            ]
        return result
