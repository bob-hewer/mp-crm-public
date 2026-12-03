"""Pin matching published versions in the originating record transaction."""

import hashlib
from dataclasses import replace
from uuid import UUID

from pydantic import JsonValue

from mp_crm.core.access.record_event_visibility import (
    DeletedRecordWitnesses,
    deleted_record_witnesses,
)
from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.core.execution.changes import Change
from mp_crm.core.execution.errors import JournalLimitError
from mp_crm.core.execution.i_event_deliveries import (
    MAX_DELIVERIES,
    EventDelivery,
    require_delivery_capacity,
)
from mp_crm.core.execution.json_codec import RECORD_CHANGE_BYTES, json_object
from mp_crm.core.execution.models import HandlerKey, JobRequest
from mp_crm.core.identity.virtual_identity_models import SYSTEM_USER_ID
from mp_crm.core.workflows.authority import publisher_pin, require_publication_authority
from mp_crm.core.workflows.errors import WorkflowConfigurationError
from mp_crm.core.workflows.event_conditions import WorkflowEventConditions
from mp_crm.core.workflows.event_settings import EventSettings
from mp_crm.core.workflows.execution_models import PublishedWorkflow
from mp_crm.core.workflows.i_execution_repository import IWorkflowExecutionRepository
from mp_crm.core.workflows.record_outputs import (
    JSON_OBJECT,
    WorkflowRecordOutputs,
    trigger_record_fields,
)
from mp_crm.core.workflows.timer_models import (
    FieldDateSettings,
    date_instant,
    date_request,
)
from mp_crm.records.field_catalogue import payload_field_values

EVENT_HANDLER = HandlerKey("workflow.event", 1)
EVENT_KINDS = {
    "record.create": "create",
    "record.read": "read",
    "record.update": "update",
    "record.calculate": "update",
    "record.delete": "delete",
    "record.restore": "restore",
    "record.purge": "purge",
    "relation.link": "relate",
    "relation.unlink": "unrelate",
    "pipeline.transition": "pipeline_transition",
}


def pipeline_event_key(
    version_id: UUID, event_id: UUID, kind: str, scope_id: str
) -> str:
    identity = f"{version_id}:{event_id}:{kind}:{scope_id}"
    return "workflow-event:" + hashlib.sha256(identity.encode()).hexdigest()


class WorkflowEventDeliveries:
    def __init__(
        self,
        repository: IWorkflowExecutionRepository,
        conditions: WorkflowEventConditions,
        outputs: WorkflowRecordOutputs,
    ) -> None:
        self._repository = repository
        self._conditions = conditions
        self._outputs = outputs

    async def resolve(
        self, change: Change, payload: dict[str, object]
    ) -> tuple[EventDelivery, ...]:
        return (await self.resolve_many(((change, payload),)))[0]

    async def resolve_many(
        self,
        entries: tuple[tuple[Change, dict[str, object]], ...],
        *,
        visibility: DeletedRecordWitnesses | None = None,
    ) -> tuple[tuple[EventDelivery, ...], ...]:
        # Only this journal flush owns the selection. A later flush/publication
        # starts fresh; conditions still run for each before/after pair.
        selected: dict[tuple[str, tuple[str, ...]], tuple[PublishedWorkflow, ...]] = {}
        settings: dict[UUID, EventSettings | FieldDateSettings] = {}
        result: list[tuple[EventDelivery, ...]] = []
        deleted, witnesses = (
            visibility if visibility is not None else deleted_record_witnesses(entries)
        )
        count = 0
        for change, payload in entries:
            if change.context.suppress_automation:
                result.append(())
                continue
            kind = EVENT_KINDS.get(change.event_type)
            if kind is None:
                result.append(())
                continue
            kinds = (kind, "field_date") if kind in {"create", "update"} else (kind,)
            key = (change.object_key, kinds)
            if key not in selected:
                selected[key] = await self._repository.published_matching(*key)
            deliveries = await self._resolve(
                change,
                payload,
                selected[key],
                settings,
                (deleted, witnesses),
                MAX_DELIVERIES - count,
            )
            count += len(deliveries)
            if count > MAX_DELIVERIES:
                raise JournalLimitError
            result.append(deliveries)
        return tuple(result)

    async def _resolve(  # noqa: PLR0913 - one flush selection plus remaining delivery budget
        self,
        change: Change,
        payload: dict[str, object],
        versions: tuple[PublishedWorkflow, ...],
        parsed: dict[UUID, EventSettings | FieldDateSettings],
        visibility: DeletedRecordWitnesses,
        budget: int,
    ) -> tuple[EventDelivery, ...]:
        kind = EVENT_KINDS[change.event_type]
        if kind == "pipeline_transition":
            return await self._pipeline(change, payload, versions, budget)
        result: list[EventDelivery] = []
        for version in versions:
            trigger = version.definition.trigger
            if not version.enabled:
                continue
            if version.id not in parsed:
                parsed[version.id] = (
                    version.prepared_settings
                    if version.prepared_settings is not None
                    else FieldDateSettings.model_validate(trigger.config.get("timer"))
                    if trigger.kind == "field_date"
                    else EventSettings.model_validate(trigger.config.get("event", {}))
                )
            settings = parsed[version.id]
            if (
                isinstance(settings, FieldDateSettings)
                and kind in {"create", "update"}
                and trigger.object_key == change.object_key
                and change.record_id is not None
            ):
                request = _date_delivery(change, version, settings)
                if request is not None:
                    require_delivery_capacity(len(result), 1, budget)
                    result.append(
                        EventDelivery(f"workflow.{version.workflow_id}", request)
                    )
                continue
            if (
                not isinstance(settings, EventSettings)
                or trigger.kind != kind
                or trigger.object_key != change.object_key
            ):
                continue
            if not await self._authorized_match(
                change, payload, version, settings, visibility
            ):
                continue
            require_delivery_capacity(len(result), 1, budget)
            result.extend(
                await self._event_request(change, payload, version, visibility)
            )
        return tuple(result)

    async def _authorized_match(
        self,
        change: Change,
        payload: dict[str, object],
        version: PublishedWorkflow,
        settings: EventSettings,
        visibility: DeletedRecordWitnesses,
    ) -> bool:
        if change.context.effective_user_id != SYSTEM_USER_ID:
            return await self._matches(change, settings)
        actor = publisher_pin(version.definition.trigger)
        if actor is None:
            return False
        try:
            await require_publication_authority(self._repository, version, actor)
        except WorkflowConfigurationError:
            return False
        return await self._conditions.matches_maintenance(
            change, settings, actor, payload, visibility
        )

    async def _event_request(
        self,
        change: Change,
        payload: dict[str, object],
        version: PublishedWorkflow,
        visibility: DeletedRecordWitnesses,
    ) -> tuple[EventDelivery, ...]:
        event_id = UUID(str(payload["eventId"]))
        context = replace(
            change.context, causation_id=event_id, depth=change.context.depth + 1
        )
        maintenance = change.context.effective_user_id == SYSTEM_USER_ID
        actor = publisher_pin(version.definition.trigger)
        if maintenance:
            if actor is None:
                # Malformed publications cannot stop retention or inherit System.
                return ()
            context = replace(context, effective_user_id=actor)
        key = f"workflow-event:{version.id}:{event_id}"
        deleted, witnesses = (
            await self._conditions.visibility_proof(
                actor, payload, visibility, change.context
            )
            if maintenance and actor is not None
            else ({}, [])
        )
        proof = (
            {
                "deletedRecords": deleted,
                "deletedVisibility": [
                    w.model_dump(mode="json", by_alias=True) for w in witnesses
                ],
            }
            if maintenance
            else {}
        )
        record = await self._record(
            change,
            version,
            context.effective_user_id,
            visibility=(deleted, witnesses) if maintenance else None,
        )
        return (
            EventDelivery(
                f"workflow.{version.workflow_id}",
                JobRequest(
                    EVENT_HANDLER,
                    {
                        "versionId": str(version.id),
                        "event": payload,
                        **({"record": record} if record is not None else {}),
                        **proof,
                    },
                    context,
                    idempotency_key=key,
                    namespace="event",
                ),
            ),
        )

    async def _record(
        self,
        change: Change,
        version: PublishedWorkflow,
        actor: UUID | None,
        *,
        visibility: DeletedRecordWitnesses | None = None,
    ) -> dict[str, JsonValue] | None:
        snapshot = await self._source_snapshot(
            change, version, actor, visibility=visibility
        )
        if (
            actor is not None
            and snapshot is not None
            and change.event_type != "record.purge"
        ):
            await self._outputs.related(actor, version.definition.graph, [snapshot])
        return snapshot

    async def _source_snapshot(
        self,
        change: Change,
        version: PublishedWorkflow,
        actor: UUID | None,
        *,
        visibility: DeletedRecordWitnesses | None = None,
    ) -> dict[str, JsonValue] | None:
        fields = trigger_record_fields(version.definition.graph)
        if actor is None or change.record_id is None or fields == frozenset():
            return None
        details = json_object(
            change.details_json, record=True, maximum_bytes=RECORD_CHANGE_BYTES
        )
        snapshot = details.get("after") or details.get("before")
        if is_string_object(snapshot):
            return await self._outputs.captured(
                actor,
                change.object_key,
                JSON_OBJECT.validate_python(snapshot),
                hydrate=change.event_type != "record.purge",
                fields=fields,
            )
        # Relation and pipeline events have no scalar envelope in their journal
        # entry. Read it now, in the originating transaction, never in a later step.
        if visibility is not None and str(change.record_id) in visibility[0].get(
            change.object_key, []
        ):
            return await self._outputs.current(
                actor,
                change.object_key,
                change.record_id,
                fields,
                deleted_visibility=tuple(visibility[1]),
            )
        return await self._outputs.current(
            actor, change.object_key, change.record_id, fields
        )

    async def _pipeline(
        self,
        change: Change,
        payload: dict[str, object],
        versions: tuple[PublishedWorkflow, ...],
        budget: int,
    ) -> tuple[EventDelivery, ...]:
        if change.context.effective_user_id == SYSTEM_USER_ID:
            return ()
        hooks = payload.get("pipelineHooks")
        if not is_object_array(hooks):
            return ()
        result: list[EventDelivery] = []
        event_id = UUID(str(payload["eventId"]))
        for version in versions:
            trigger = version.definition.trigger
            if not version.enabled:
                continue
            settings = EventSettings.model_validate(trigger.config.get("event", {}))
            if not await self._matches(change, settings):
                continue
            for hook in hooks:
                if not is_string_object(hook):
                    continue
                selected = hook.get("workflowIds")
                if (
                    not is_object_array(selected)
                    or str(version.workflow_id) not in selected
                ):
                    continue
                scope = {"kind": hook["scope"], "id": hook["scopeId"]}
                key = pipeline_event_key(
                    version.id, event_id, str(scope["kind"]), str(scope["id"])
                )
                context = replace(
                    change.context,
                    causation_id=event_id,
                    depth=change.context.depth + 1,
                )
                record = await self._record(change, version, context.effective_user_id)
                require_delivery_capacity(len(result), 1, budget)
                result.append(
                    EventDelivery(
                        f"workflow.{version.workflow_id}.{scope['kind']}.{scope['id']}",
                        JobRequest(
                            EVENT_HANDLER,
                            {
                                "versionId": str(version.id),
                                "event": {**payload, "pipelineScope": scope},
                                **({"record": record} if record is not None else {}),
                            },
                            context,
                            idempotency_key=key,
                            namespace="event",
                        ),
                    )
                )
        return tuple(result)

    async def _matches(
        self,
        change: Change,
        settings: EventSettings,
    ) -> bool:
        if not (
            settings.fields
            or settings.filters
            or settings.relation_id
            or settings.target_key
        ):
            return True
        return await self._conditions.matches(change, settings)


def _date_delivery(
    change: Change,
    version: PublishedWorkflow,
    settings: FieldDateSettings,
) -> JobRequest | None:
    details = json_object(
        change.details_json, record=True, maximum_bytes=RECORD_CHANGE_BYTES
    )
    after = details.get("after")
    values = payload_field_values(after) if is_string_object(after) else None
    if not is_string_object(values) or change.record_id is None:
        return None
    before = details.get("before")
    previous = payload_field_values(before) if is_string_object(before) else None
    if (
        change.event_type != "record.create"
        and is_string_object(previous)
        and (
            date_instant(previous.get(settings.field_key), settings)
            == date_instant(values.get(settings.field_key), settings)
        )
    ):
        return None
    return date_request(version, change.record_id, values.get(settings.field_key))
