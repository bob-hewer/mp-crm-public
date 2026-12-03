"""View drivers must be readable; configuration never grants data access."""

from dataclasses import replace
from typing import TYPE_CHECKING
from uuid import UUID

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.pipelines.store import PipelineStore
from mp_crm.presentation.entity_ui import entity_ui, parse_calendar
from mp_crm.records.field_catalogue import readable_fields

if TYPE_CHECKING:
    from mp_crm.core.access.decision import RecordDecision
    from mp_crm.pipelines.models import PipelineConfiguration
    from mp_crm.presentation.specs import EntityUI


class PresentationAccess:
    def __init__(
        self, authorization: RecordAuthorization, pipelines: PipelineStore
    ) -> None:
        self._authorization = authorization
        self._pipelines = pipelines

    async def pipeline_creation(
        self, decision: "RecordDecision", status_field: str
    ) -> "PipelineConfiguration | None":
        if (
            decision.definition.field(status_field).config.get("pipelineRole")
            != "status"
        ):
            return None
        _, config = await self._pipelines.get(decision.definition.key)
        if not config.pipelines or config.status_field != status_field:
            return None
        return config

    async def resolve(
        self,
        actor_id: UUID,
        object_key: str,
        kind: str,
        calendar_mapping: object | None = None,
    ) -> "tuple[RecordDecision, EntityUI]":
        decision = await self._authorization.resolve(actor_id, object_key)
        decision.require("read")
        ui = entity_ui(decision.definition)
        if calendar_mapping is not None:
            # A private global-calendar mapping only selects a presentation. The
            # same field validation and authorization still own every read/write.
            if kind != "calendar":
                raise AccessDeniedError
            ui = replace(
                ui,
                calendar=parse_calendar(
                    calendar_mapping, readable_fields(decision.definition)
                ),
            )
        if kind == "kanban":
            if ui.kanban is None or not decision.field_readable(ui.kanban.status_field):
                raise AccessDeniedError
        elif kind == "calendar":
            spec = ui.calendar
            if spec is None:
                raise AccessDeniedError
            # Hidden optional color does not disable events; it simply produces no
            # color.
            fields = (
                spec.start_field,
                spec.end_field,
                spec.duration_field,
                spec.all_day_field,
            )
            if any(
                key is not None and not decision.field_readable(key) for key in fields
            ):
                raise AccessDeniedError
        elif kind != "table":
            raise AccessDeniedError
        return decision, ui
