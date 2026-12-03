"""Record-event selection is evaluated against the originating event snapshot."""

from typing import Literal
from uuid import UUID

from pydantic import Field, JsonValue

from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.core.workflows.definition import WorkflowModel
from mp_crm.records.field_catalogue import payload_field_values
from mp_crm.records.filter_matcher import ConditionContext, matches_filters
from mp_crm.records.filters import parse_filters
from mp_crm.records.models import ObjectDefinition


class EventSettings(WorkflowModel):
    fields: tuple[str, ...] = Field(default=(), max_length=200)
    field_mode: Literal["any", "all"] = "any"
    filters: list[JsonValue] = Field(default_factory=list[JsonValue], max_length=20)
    relation_key: str | None = None
    relation_id: UUID | None = None
    target_key: str | None = None

    def selected(self, details: dict[str, object]) -> bool:
        if self.relation_id is not None and details.get("relationId") != str(
            self.relation_id
        ):
            return False
        if self.target_key and details.get("targetKey") != self.target_key:
            return False
        changed = details.get("changedFields", [])
        if self.fields:
            if not isinstance(changed, list):
                return False
            checks = [field in changed for field in self.fields]
            if not (all(checks) if self.field_mode == "all" else any(checks)):
                return False
        return True

    def matches(
        self,
        details: dict[str, object],
        definition: ObjectDefinition,
        context: ConditionContext | None = None,
    ) -> bool:
        if not self.selected(details):
            return False
        filters = parse_filters(self.filters, definition)
        if not filters:
            return True
        snapshot = details.get("after") or details.get("before")
        if not is_string_object(snapshot):
            return False
        values = payload_field_values(snapshot)
        return matches_filters(filters, values, definition, context)
