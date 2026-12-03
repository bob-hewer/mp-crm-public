"""One-hop, read-only fields used in presentation layouts."""

from __future__ import annotations

from dataclasses import replace
from functools import cached_property
from typing import TYPE_CHECKING, cast

from mp_crm.presentation.parsing import field_key
from mp_crm.records.errors import DefinitionError, fail_definition
from mp_crm.records.field_catalogue import readable_fields
from mp_crm.relations.graph import RelationGraph

if TYPE_CHECKING:
    from collections.abc import Sequence

    from mp_crm.core.access.decision import RecordDecision
    from mp_crm.records.models import ObjectDefinition


def display_key(raw: object) -> str:
    if isinstance(raw, str) and "." in raw:
        left, right = raw.split(".", 1)
        return field_key(left) + "." + field_key(right)
    return field_key(raw)


def relation_targets(
    definition: ObjectDefinition, key: str, graph: RelationGraph
) -> tuple[ObjectDefinition, ...]:
    endpoint = graph.endpoint(definition.key, key)
    if endpoint.source.key == definition.key and endpoint.spec.source_field == key:
        return endpoint.targets
    return (endpoint.source,)


def display_target(
    definition: ObjectDefinition, path: str, graph: RelationGraph | None
) -> ObjectDefinition | None:
    relation, child = display_key(path).split(".")
    source = next((f for f in definition.fields if f.key == relation), None)
    if (
        source is None
        or source.archived
        or source.hidden
        or not source.api_read
        or source.type != "relation"
    ):
        fail_definition(
            "Related display fields require an active readable to-one relation"
        )
    if graph is None:
        return None  # Standalone layout reads lack the candidate publication catalogue.
    targets = relation_targets(definition, relation, graph)
    if len(targets) != 1 or targets[0].archived:
        fail_definition("A related display field requires a single target object")
    field = next((f for f in readable_fields(targets[0]) if f.key == child), None)
    if (
        field is None
        or field.archived
        or field.hidden
        or not field.api_read
        or not (field.presentation_detail or field.presentation_list)
        or field.type in {"relation", "relation_many"}
    ):
        fail_definition("Unknown or unavailable related display field")
    return targets[0]


class LayoutDisplayPaths:
    def __init__(self, definitions: Sequence[ObjectDefinition]) -> None:
        self.definitions = definitions

    @cached_property
    def graph(self) -> RelationGraph:
        return RelationGraph(self.definitions)


def path_visible(decision: RecordDecision, path: str) -> bool:
    relation, child = path.split(".", 1)
    try:
        target = display_target(decision.definition, path, decision.graph)
        if target is None or not decision.field_readable(relation):
            return False
        related = replace(decision, definition=target)
        return related.allows("read") and related.field_readable(child)
    except DefinitionError:
        return False


def project_widget_paths(value: dict[str, object], decision: RecordDecision) -> None:
    """Widget column paths start at the related records, not the owning card."""

    if "main" in value:
        _project_widget(cast("dict[str, object]", value["main"]), decision)
    for widget in cast("list[dict[str, object]]", value.get("leftWidgets", [])):
        _project_widget(widget, decision)
    for section in cast("list[dict[str, object]]", value.get("tabs", [])):
        for widget in cast("list[dict[str, object]]", section.get("widgets", [])):
            _project_widget(widget, decision)


def _project_widget(widget: dict[str, object], decision: RecordDecision) -> None:
    for child in cast("list[dict[str, object]]", widget.get("children", [])):
        _project_widget(child, decision)
    analytics = cast("dict[str, object]", widget.get("analytics", {}))
    if analytics.get("type") == "records" and "columns" in analytics:
        analytics["columns"] = _analytics_columns(decision, analytics)
    view = cast("dict[str, object]", widget.get("view", {}))
    for name in ("columns", "cardFields", "widths"):
        if name not in view:
            continue
        keys = list(cast("dict[str, object] | list[str]", view[name]))
        for path in keys:
            if "." not in path:
                continue
            targets = (
                relation_targets(
                    decision.definition, str(widget["field"]), decision.graph
                )
                if decision.graph
                else ()
            )
            if any(
                related.allows("read") and path_visible(related, path)
                for target in targets
                for related in (replace(decision, definition=target),)
            ):
                continue
            if name == "widths":
                cast("dict[str, object]", view[name]).pop(path)
            else:
                cast("list[str]", view[name]).remove(path)


def _analytics_columns(
    decision: RecordDecision, analytics: dict[str, object]
) -> list[str]:
    object_key = str(analytics["objectKey"])
    if decision.definition.key != object_key:
        if decision.graph is None:
            return []
        try:
            target = decision.graph.definition(object_key)
        except DefinitionError:
            return []
        decision = replace(decision, definition=target)
    if decision.definition.archived or not decision.allows("read"):
        return []
    direct = {
        field.key
        for field in readable_fields(decision.definition)
        if not field.archived and not field.hidden and field.api_read
    }
    return [
        key
        for key in cast("list[str]", analytics["columns"])
        if (
            path_visible(decision, key)
            if "." in key
            else key in direct and decision.field_readable(key)
        )
    ]
