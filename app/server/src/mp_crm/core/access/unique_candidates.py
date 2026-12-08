"""Public unique sets and authorized owner queries for the create-form picker."""

from uuid import UUID

from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.relation_filter_scope import relation_filter_scope
from mp_crm.records.errors import fail_value
from mp_crm.records.query import RecordQueryPlan
from mp_crm.relations.models import RecordReference, RelationEndpoint
from mp_crm.relations.replacements import replacement_from_value


def visible_unique_sets(decision: RecordDecision) -> tuple[tuple[str, ...], ...]:
    return tuple(
        index.fields
        for index in decision.definition.indexes
        if index.unique
        and len(index.fields) > 1
        and all(
            decision.definition.field(key).query_filter
            and decision.query_field_readable(key)
            for key in index.fields
        )
    )


def unique_candidate_plans(
    decision: RecordDecision, picker: str, context: dict[str, object] | None
) -> tuple[RecordQueryPlan, ...]:
    if not context or not decision.allows("read"):
        return ()
    plans: list[RecordQueryPlan] = []
    for fields in visible_unique_sets(decision):
        if picker not in fields:
            continue
        peers = tuple(field for field in fields if field != picker)
        if all(context.get(key) is not None for key in peers):
            filters = [_member_filter(decision, key, context[key]) for key in peers]
            plans.append(decision.query_plan(filters))
    return tuple(plans)


def _member_filter(
    decision: RecordDecision, key: str, value: object
) -> dict[str, object]:
    if decision.definition.field(key).type != "relation":
        if not isinstance(value, (str, bool, int, float)):
            fail_value("A scalar unique-set member requires a literal value")
        return {"field": key, "op": "eq", "value": value}
    scope = relation_filter_scope(decision, key)
    endpoint = RelationEndpoint(
        scope.relation,
        RecordReference(decision.definition.key, UUID(int=0)),
        scope.reverse,
    )
    ref = replacement_from_value(endpoint, value).targets[0]
    return {
        "field": key,
        "op": "has",
        "value": {"objectKey": ref.object_key, "recordId": str(ref.record_id)},
    }
