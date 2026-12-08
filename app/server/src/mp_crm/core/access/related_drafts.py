"""One-level record creation through a draft parent's authorized relation endpoint."""

from dataclasses import dataclass, replace
from uuid import UUID

from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.record_requests import RelatedDraft
from mp_crm.core.access.relation_access import ownership_endpoint
from mp_crm.core.access.relation_filter_scope import relation_filter_scope
from mp_crm.core.access.relation_target import relation_target_key
from mp_crm.records.codec import encode
from mp_crm.records.errors import fail_localized_value
from mp_crm.records.field_catalogue import record_field_values
from mp_crm.records.field_rules import rule_filters, validation_settings
from mp_crm.records.filter_matcher import ConditionContext, matches_filters
from mp_crm.records.models import RecordResult
from mp_crm.relations.models import RecordReference, RelationEndpoint
from mp_crm.relations.replacements import replacement_from_value


def draft_child_endpoint(
    parent: RecordDecision,
    field: str,
    parent_id: UUID,
    child_object: str,
    child_id: UUID,
) -> RelationEndpoint:
    parent.require("create")
    if (
        not parent.field_writable(field, "create")
        or not parent.definition.field(field).potentially_editable
    ):
        raise AccessDeniedError
    scope = relation_filter_scope(parent, field)
    forward = RelationEndpoint(
        scope.relation, RecordReference(parent.definition.key, parent_id), scope.reverse
    )
    if ownership_endpoint(forward):
        parent.require("assign")
    key = relation_target_key(forward, child_object)
    child = RelationEndpoint(
        scope.relation, RecordReference(key, child_id), not scope.reverse
    )
    if child.definition.id not in {identifier for identifier, _ in scope.targets}:
        raise AccessDeniedError
    if child.field is None:
        fail_localized_value(
            "apiValidationDraftInverse",
            "The related draft has no published inverse field",
            field=field,
        )
    target = replace(parent, definition=child.definition)
    target.require("create")
    if ownership_endpoint(child):
        target.require("assign")
    if not target.field_writable(child.field, "create") or not target.field_readable(
        child.field
    ):
        raise AccessDeniedError
    return child


def _wire_value(
    endpoint: RelationEndpoint, refs: tuple[RecordReference, ...]
) -> object:
    values = [
        {"objectKey": ref.object_key, "recordId": str(ref.record_id)}
        if endpoint.polymorphic
        else str(ref.record_id)
        for ref in refs
    ]
    return values if endpoint.many else next(iter(values), None)


@dataclass(frozen=True, slots=True)
class RelatedCreation:
    parent_values: dict[str, object]
    children: list[RelatedDraft]


def prepare_related_creation(
    decision: RecordDecision,
    parent_id: UUID,
    values: dict[str, object],
    drafts: tuple[RelatedDraft, ...],
) -> RelatedCreation:
    # Temporary until the ORM validates proposed record graphs: insert the
    # parent with existing links, then apply new edges through each child.
    parent = RecordReference(decision.definition.key, parent_id)
    selected: dict[str, set[RecordReference]] = {}
    endpoints: dict[str, RelationEndpoint] = {}
    seen = {parent_id}
    children: list[RelatedDraft] = []
    for draft in drafts:
        key = draft.field_key
        inverse = draft_child_endpoint(
            decision, key, parent_id, draft.object_key, draft.record_id
        )
        endpoint = RelationEndpoint(inverse.relation, parent, not inverse.reverse)
        endpoints[key] = endpoint
        members = selected.setdefault(key, set())
        if draft.record_id in seen or (members and not endpoint.many):
            fail_localized_value(
                "apiValidationDraftDuplicate",
                "Draft identity or single relation selected more than once",
                field=key,
            )
        seen.add(draft.record_id)
        members.add(inverse.anchor)
        inverse_field = inverse.field
        if inverse_field is None:
            raise AssertionError
        child_values = dict(draft.values)
        if inverse_field in child_values:
            linked = replacement_from_value(
                inverse, child_values[inverse_field]
            ).targets
            if parent not in linked:
                fail_localized_value(
                    "apiValidationDraftParent",
                    "The related draft refers to a different parent",
                    field=key,
                )
        else:
            child_values[inverse_field] = _wire_value(inverse, (parent,))
        children.append(
            RelatedDraft(
                key,
                draft.object_key,
                draft.record_id,
                draft.model_revision,
                child_values,
            )
        )
    prepared = dict(values)
    for key, members in selected.items():
        if key not in values:
            continue
        endpoint = endpoints[key]
        targets = replacement_from_value(endpoint, values[key]).targets
        if not members.issubset(targets):
            fail_localized_value(
                "apiValidationDraftSelection",
                "The related draft is missing from this field's selection",
                field=key,
            )
        prepared[key] = _wire_value(
            endpoint, tuple(ref for ref in targets if ref not in members)
        )
    return RelatedCreation(prepared, children)


def require_draft_gate(
    decision: RecordDecision, parent: RecordResult, drafts: list[RelatedDraft]
) -> None:
    for key in sorted({draft.field_key for draft in drafts}):
        field = decision.definition.field(key)
        if "validation" not in field.rules:
            continue
        spec = validation_settings(field.rules["validation"])
        if spec.on_enter is None or not any(
            draft.field_key == key and draft.object_key == spec.related_object
            for draft in drafts
        ):
            continue
        gate = rule_filters(spec.on_enter, decision.definition, allow_left=True)
        decision.validate_query(gate, None)
        candidate = {
            key: encode(value)
            for key, value in record_field_values(parent, decision.definition).items()
        }
        if matches_filters(
            gate,
            candidate,
            decision.definition,
            ConditionContext(reject_expression_errors=True),
        ):
            # Until the ORM can validate a whole proposed graph before materializing
            # rollups, a newly posted owner could count its own staged lines twice.
            fail_localized_value(
                "apiValidationDraftGate",
                "Save related drafts before entering the state that validates them",
                field=key,
            )
