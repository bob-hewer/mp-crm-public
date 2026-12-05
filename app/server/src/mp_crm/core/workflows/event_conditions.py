"""Snapshot predicates and authorized relation operands in the originating UoW."""

from __future__ import annotations

from dataclasses import replace
from typing import TYPE_CHECKING

from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.record_event_visibility import (
    DeletedRecordWitnesses,
    project_event_visibility,
    require_record_event_visibility,
    retention_event_visibility,
)
from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.core.execution.json_codec import RECORD_CHANGE_BYTES, json_object
from mp_crm.records.condition_evaluator import ConditionEvaluator
from mp_crm.records.field_catalogue import payload_field_values
from mp_crm.records.filter_matcher import ConditionContext
from mp_crm.records.filters import parse_filters

if TYPE_CHECKING:
    from uuid import UUID

    from mp_crm.core.access.authorization import RecordAuthorization
    from mp_crm.core.execution.changes import Change
    from mp_crm.core.execution.context import ExecutionContext
    from mp_crm.core.workflows.event_settings import EventSettings
    from mp_crm.records.reader import RecordReader


class WorkflowEventConditions:
    def __init__(
        self, authorization: RecordAuthorization, reader: RecordReader
    ) -> None:
        self._authorization = authorization
        self._reader = reader

    async def visibility_proof(
        self,
        actor_id: UUID,
        payload: dict[str, object],
        visibility: DeletedRecordWitnesses,
        context: ExecutionContext,
    ) -> DeletedRecordWitnesses:
        visibility = await retention_event_visibility(
            self._authorization, self._reader, actor_id, payload, context, visibility
        )
        return await project_event_visibility(
            self._authorization, actor_id, payload, visibility
        )

    async def matches_maintenance(
        self,
        change: Change,
        settings: EventSettings,
        actor_id: UUID,
        payload: dict[str, object],
        visibility: DeletedRecordWitnesses,
    ) -> bool:
        if change.record_id is None:
            return False
        try:
            deleted, witnesses = await retention_event_visibility(
                self._authorization,
                self._reader,
                actor_id,
                payload,
                change.context,
                visibility,
            )
            await require_record_event_visibility(
                self._authorization, self._reader, actor_id, payload, deleted, witnesses
            )
        except AccessDeniedError:
            return False
        return await self.matches(
            replace(
                change, context=replace(change.context, effective_user_id=actor_id)
            ),
            settings,
        )

    async def _selected(
        self, change: Change, settings: EventSettings, details: dict[str, object]
    ) -> bool:
        if settings.relation_key is None or settings.relation_id is not None:
            return settings.selected(details)
        # Portable event selections resolve against the installation receiving
        # the event. The journal always identifies edges by their physical UUID.
        actor = change.context.effective_user_id
        if actor is None:
            return False
        try:
            decision = await self._authorization.resolve(actor, change.object_key)
        except AccessDeniedError:
            return False
        return settings.selected(details, decision.definition.id)

    async def matches(self, change: Change, settings: EventSettings) -> bool:
        details = json_object(
            change.details_json, record=True, maximum_bytes=RECORD_CHANGE_BYTES
        )
        if not await self._selected(change, settings, details):
            return False
        if not settings.filters:
            return True
        actor_id = change.context.effective_user_id
        if actor_id is None:
            return False
        try:
            decision = await self._authorization.resolve(actor_id, change.object_key)
            parsed = parse_filters(settings.filters, decision.definition)
            decision.validate_query(parsed, None)
        except AccessDeniedError:
            return False
        snapshot = details.get("after") or details.get("before")
        if not is_string_object(snapshot):
            return False
        values = payload_field_values(snapshot)
        context = ConditionContext(
            actor_id=change.context.effective_user_id,
            record_id=change.record_id,
            object_key=change.object_key,
        )
        evaluator = ConditionEvaluator(self._reader, decision, values, context)
        return all(
            [
                await evaluator.matches(raw, item)
                for raw, item in zip(settings.filters, parsed, strict=True)
            ]
        )
