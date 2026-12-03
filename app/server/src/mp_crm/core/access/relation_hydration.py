"""Bounded read decorations; never a relation mutation baseline or query owner."""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import TYPE_CHECKING, Literal

from mp_crm.core.access.administration import permits
from mp_crm.records.errors import fail_value
from mp_crm.records.models import RecordResult, ReferencePresentation
from mp_crm.records.projection import RecordProjection

if TYPE_CHECKING:
    from uuid import UUID

    from mp_crm.core.access.decision import RecordDecision
    from mp_crm.relations.models import RelationDefinition

MAX_HYDRATED_FIELDS = 50
MAX_HYDRATED_ITEMS = 5000
MAX_HYDRATED_LIMIT = 50
MAX_HYDRATED_ANCHORS = 50


@dataclass(frozen=True, slots=True)
class RelationHydration:
    fields: tuple[str, ...] | None = None
    limit: int = MAX_HYDRATED_LIMIT
    # Server-projected table columns may restrict display, never grant field read.
    visible_fields: frozenset[str] | None = None

    def __post_init__(self) -> None:
        if not 1 <= self.limit <= MAX_HYDRATED_LIMIT:
            fail_value("Relation hydration limit must be between 1 and 50")
        if self.fields is not None and (
            len(self.fields) > MAX_HYDRATED_FIELDS
            or len(set(self.fields)) != len(self.fields)
        ):
            fail_value("Relation hydration requires at most 50 distinct fields")


def bounded_preview_limit(anchors: int, fields: int, requested: int) -> int:
    """Give every selected field equal coverage, bounding final embedded rows."""
    if not 1 <= requested <= MAX_HYDRATED_LIMIT:
        fail_value("Relation hydration limit must be between 1 and 50")
    if anchors < 0 or fields < 0:
        fail_value("Relation hydration cardinalities must be nonnegative")
    cardinality = anchors * fields
    if not cardinality:
        return requested
    if cardinality > MAX_HYDRATED_ITEMS:
        fail_value("Relation hydration exceeds the preview budget")
    return min(requested, MAX_HYDRATED_ITEMS // cardinality)


def reference_projection(decision: RecordDecision) -> RecordProjection:
    """Read only published label/image inputs through the existing record reader."""
    fields = {field.key: field for field in decision.definition.fields}
    title = fields[decision.definition.title_field]
    selected: set[UUID] = (
        {title.id}
        if decision.definition.key != "Tag" or decision.field_readable(title.key)
        else set()
    )
    image = fields.get("recordImage")
    if image is not None and decision.field_readable(image.key):
        selected.add(image.id)
    color = fields.get("color")
    if (
        decision.definition.key == "Tag"
        and color is not None
        and decision.field_readable(color.key)
    ):
        selected.add(color.id)
    return RecordProjection(decision.definition.id, frozenset(selected))


def reference_presentation(
    decision: RecordDecision, record: RecordResult
) -> ReferencePresentation:
    readable = record.reference_readable
    target = decision.definition
    opening: Literal["record", "user"] | None = None
    if readable:
        if target.key == "User":
            if decision.administrator or permits(decision.policy, "users", "read"):
                opening = "user"
        elif target.persistence == "physical" and target.key not in {"Group", "Role"}:
            opening = "record"
    has_image = target.key == "User" or (
        readable
        and any(
            field.type == "image" and decision.field_readable(field.key)
            for field in target.fields
        )
    )
    value = record.values.get("color") if readable and target.key == "Tag" else None
    color = (
        value
        if isinstance(value, str) and re.fullmatch(r"#[0-9a-fA-F]{6}", value)
        else None
    )
    return ReferencePresentation(opening, has_image, color)


def hydration_endpoints(
    decision: RecordDecision, options: RelationHydration
) -> dict[str, tuple[RelationDefinition, bool]]:
    """Intersect requested display fields with the applied active endpoint graph."""
    graph = decision.graph
    if graph is None:
        return {}
    endpoints: dict[str, tuple[RelationDefinition, bool]] = {}
    for relation in graph.all():
        if relation.source.key == decision.definition.key:
            endpoints[relation.spec.source_field] = (relation, False)
        inverse = relation.spec.inverse_field(decision.definition.key)
        if inverse is not None:
            endpoints[inverse] = (relation, True)
    requested = frozenset(options.fields or ())
    return {
        key: endpoint
        for key, endpoint in endpoints.items()
        if key in requested
        and decision.field_readable(key)
        and (options.visible_fields is None or key in options.visible_fields)
    }
