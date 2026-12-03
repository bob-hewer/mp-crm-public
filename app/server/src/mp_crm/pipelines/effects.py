"""Typed entry assignments; normal record codecs and writers own persistence."""

from datetime import datetime
from uuid import UUID
from zoneinfo import ZoneInfo

from mp_crm.fields.catalogue import ARRAY_TYPES
from mp_crm.pipelines.models import PipelineConfiguration, Requirements
from mp_crm.presentation.calendar_values import timezone_name
from mp_crm.records.codec import decode, encode
from mp_crm.records.errors import fail_value
from mp_crm.records.models import ObjectDefinition
from mp_crm.relations.graph import RelationGraph
from mp_crm.relations.models import RecordReference, RelationEndpoint
from mp_crm.relations.replacements import replacement_from_value


def validate_effects(
    item: Requirements,
    definition: ObjectDefinition,
    config: PipelineConfiguration,
    graph: RelationGraph | None = None,
) -> None:
    managed = {
        config.status_field,
        config.pipeline_field,
        config.entered_at_field,
        config.duration_field,
    }
    for effect in item.effects:
        field = definition.field(effect.field)
        if (
            field.key in managed
            or field.archived
            or field.computed
            or not field.api_write
            or field.editability != "editable"
        ):
            fail_value("Pipeline effects require active editable ordinary fields")
        if effect.kind == "now" and field.type not in {"date", "datetime"}:
            fail_value("A now effect requires a date or datetime field")
        if effect.kind == "actor" and not (
            field.type == "relation"
            and any(
                relation.source_field == field.key
                and relation.target == "User"
                and relation.kind in {"many_to_one", "one_to_one"}
                for relation in definition.relations
            )
        ):
            fail_value("An actor effect requires a to-one User relation")
        if effect.kind == "set" and field.type not in {"relation", "relation_many"}:
            decode(field, effect.value)
        if effect.kind == "clear" and field.type not in {"relation", "relation_many"}:
            decode(field, [] if field.type in ARRAY_TYPES else None)
        if field.type in {"relation", "relation_many"} and graph is not None:
            relation = graph.endpoint(definition.key, field.key)
            reverse = (
                relation.source.key != definition.key
                or relation.spec.source_field != field.key
            )
            endpoint = RelationEndpoint(
                relation, RecordReference(definition.key, UUID(int=0)), reverse
            )
            if effect.kind == "set":
                replacement_from_value(endpoint, effect.value)
            if effect.kind == "clear" and field.required:
                fail_value("Required relation fields cannot be cleared by effects")


def entry_effects(
    requirements: tuple[Requirements, ...],
    definition: ObjectDefinition,
    timestamp: datetime,
    actor: UUID | None,
    time_zone: str = "UTC",
) -> dict[str, object]:
    values: dict[str, object] = {}
    for item in requirements:
        for effect in item.effects:
            field = definition.field(effect.field)
            if effect.kind == "set":
                value: object = effect.value
            elif effect.kind == "clear":
                value = [] if field.type in ARRAY_TYPES | {"relation_many"} else None
            elif effect.kind == "now":
                value = encode(
                    timestamp.astimezone(ZoneInfo(timezone_name(time_zone))).date()
                    if field.type == "date"
                    else timestamp
                )
            else:
                if actor is None:
                    fail_value("Pipeline actor effects require an execution account")
                value = str(actor)
            values[field.key] = value
    return values
