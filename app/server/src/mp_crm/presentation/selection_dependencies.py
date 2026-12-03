"""Conservative field proof for reusing a selection after a local record update.

This does not authorize reuse after create/delete, relation/reorder events, an
external mutation, or a model/policy change. Default table order is created_at/id;
kanban's manual rank/created_at/id order is unchanged by ordinary scalar updates.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.records.errors import RecordError
from mp_crm.records.filters import (
    DynamicFilter,
    iter_filters,
    normalize_search,
    parse_filters,
)

if TYPE_CHECKING:
    from mp_crm.core.access.decision import RecordDecision
    from mp_crm.core.access.models import RecordQuery
    from mp_crm.presentation.coloring import ColoringSpec


def selection_dependencies(
    decision: RecordDecision,
    query: RecordQuery,
    coloring: ColoringSpec | None,
    extra_fields: tuple[str, ...] = (),
) -> list[str] | None:
    """Expose only readable, complete local drivers; unknown means refetch."""
    definition = decision.definition
    fields = {field.key: field for field in definition.fields}
    if query.task_workspace is not None or query.task_tree_roots:
        # Workspace membership can change independently of scalar record fields.
        return None
    if definition.persistence != "physical" or any(
        (field.computed or field.clock_dependent) and decision.field_readable(field.key)
        for field in definition.fields
    ):
        return None
    dependencies = set(extra_fields)
    # Include action-permission drivers even when read visibility is unrestricted.
    dependencies.update(
        key for key in (definition.owner_field, definition.group_field) if key
    )
    if query.sort_field:
        dependencies.add(query.sort_field)
    if normalize_search(query.search):
        dependencies.update(decision.searchable_fields())
    conditions = _condition_dependencies(decision, query, coloring)
    if conditions is None:
        return None
    dependencies.update(conditions)
    if coloring and coloring.field:
        dependencies.add(coloring.field)
    for key in dependencies:
        field = fields.get(key)
        if (
            field is None
            or field.hidden
            or field.archived
            or field.computed
            or not decision.field_readable(key)
        ):
            return None
    return sorted(dependencies)


def _condition_dependencies(
    decision: RecordDecision, query: RecordQuery, coloring: ColoringSpec | None
) -> set[str] | None:
    try:
        conditions = list(decision.parse_query(query.filters, query.sort_field))
        if coloring:
            for rule in coloring.rules:
                parsed = parse_filters(rule.filters, decision.definition)
                decision.validate_query(parsed, None)
                conditions.extend(parsed)
    except (RecordError, AccessDeniedError):
        return None
    dependencies: set[str] = set()
    for condition in iter_filters(conditions):
        if isinstance(condition, DynamicFilter) or "." in condition.field:
            return None
        dependencies.add(condition.field)
    return dependencies
