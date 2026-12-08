"""Validate authored field predicates inside the record write transaction."""

from dataclasses import replace
from uuid import UUID

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.relation_filter_scope import relation_filter_scope
from mp_crm.fields.catalogue import RELATION_TYPES
from mp_crm.fields.value_presence import is_empty_value
from mp_crm.orm.relations.repository import RelationRepository
from mp_crm.records.condition_inputs import ConditionInputs, record_candidate
from mp_crm.records.errors import (
    FieldFailure,
    LocalizedValidationError,
    ValueValidationError,
    field_failure,
    require_valid_fields,
)
from mp_crm.records.field_catalogue import readable_field
from mp_crm.records.field_rules import (
    FieldValidationRule,
    RelationRuleState,
    RelationWriteScope,
    has_relation_write_rule,
    rule_dependencies,
    validation_settings,
)
from mp_crm.records.filter_matcher import matches_filters
from mp_crm.records.filters import (
    FieldRuleScope,
    FilterNode,
    iter_filters,
    parse_filters,
)
from mp_crm.records.models import ObjectDefinition, RecordResult
from mp_crm.records.related_validation import RelatedValidation
from mp_crm.relations.models import RecordReference, RelationEndpoint


class FieldValidation:
    def __init__(
        self,
        authorization: RecordAuthorization,
        inputs: ConditionInputs,
        relations: RelationRepository,
    ) -> None:
        self._authorization, self._inputs, self._relations = (
            authorization,
            inputs,
            relations,
        )

    async def validate(
        self,
        actor: UUID | None,
        definition: ObjectDefinition,
        current: RecordResult | None,
        candidate: dict[str, object],
        *,
        links: RelationWriteScope | None = None,
    ) -> None:
        errors = await self._relation_rules(definition, current, candidate, links)
        parsed, related = self._applicable_rules(definition, links)
        if not parsed and not related and not errors:
            return
        if actor is None:
            # Resolving protected related inputs requires a write principal.
            if parsed or related:
                raise AccessDeniedError
            require_valid_fields(tuple(errors))
            return
        decision = await self._authorization.resolve(
            actor, definition.key, reference=definition.persistence != "physical"
        )
        # Inverse errors already address the authorized anchor's control. For
        # direct failures, disclosing a private relation key would leak metadata.
        if any(
            error.field
            and not isinstance(error, LocalizedValidationError)
            and not decision.field_readable(error.field)
            for error in errors
        ):
            raise AccessDeniedError
        if parsed:
            errors.extend(
                await self._dynamic_rules(decision, current, candidate, parsed)
            )
        validator = RelatedValidation(self._inputs, self._relations)
        for key, rule in related:
            control = links.inverse.get(key, key) if links else key
            try:
                if await validator.rejects(
                    decision,
                    current,
                    candidate,
                    key,
                    rule,
                    applied_links=links is not None,
                ):
                    errors.append(
                        LocalizedValidationError(
                            "recordFieldValidation",
                            rule.message,
                            rule.message,
                            field=control,
                        )
                    )
            except ValueValidationError as cause:
                error = field_failure(control, cause)
                # A nested value codec can name a different (linked) field.
                # This mutation reports the submitted relation control.
                error.field = control
                errors.append(error)
        require_valid_fields(tuple(errors))

    @staticmethod
    def _applicable_rules(
        definition: ObjectDefinition, links: RelationWriteScope | None
    ) -> tuple[
        list[tuple[str, tuple[FilterNode, ...], str]],
        list[tuple[str, FieldValidationRule]],
    ]:
        parsed: list[tuple[str, tuple[FilterNode, ...], str]] = []
        related: list[tuple[str, FieldValidationRule]] = []
        for field in definition.fields:
            if field.archived or "validation" not in field.rules:
                continue
            spec = validation_settings(field.rules["validation"])
            if spec.related_object:
                if links is None or not links.edges_only or field.key in links.changed:
                    related.append((field.key, spec))
                continue
            filters = parse_filters(
                spec.invalid_when,
                definition,
                rule_scope=FieldRuleScope(subject=field.key),
            )
            if (
                links is None
                or not links.edges_only
                or any(
                    path.split(".")[0] in links.changed
                    for condition in iter_filters(filters)
                    for path in rule_dependencies(condition)
                )
            ):
                parsed.append((field.key, filters, spec.message))
        return parsed, related

    async def _dynamic_rules(
        self,
        decision: RecordDecision,
        current: RecordResult | None,
        candidate: dict[str, object],
        parsed: list[tuple[str, tuple[FilterNode, ...], str]],
    ) -> list[FieldFailure]:
        definition = decision.definition
        conditions = tuple(node for _, filters, _ in parsed for node in filters)
        if current is not None:
            candidate = await self._existing_relations(
                decision, current, candidate, conditions
            )
        context = await self._inputs.capture(decision, current, candidate, conditions)
        context = replace(context, reject_expression_errors=True)
        errors: list[FieldFailure] = []
        for field, filters, message in parsed:
            try:
                if not matches_filters(filters, candidate, definition, context):
                    continue
            except ValueValidationError as cause:
                error = field_failure(field, cause)
            else:
                error = LocalizedValidationError(
                    "recordFieldValidation", message, message, field=field
                )
            if not decision.field_readable(field):
                # An error must not identify a hidden target or disclose its message.
                raise AccessDeniedError
            errors.append(error)
        return errors

    async def _relation_rules(
        self,
        definition: ObjectDefinition,
        current: RecordResult | None,
        draft: dict[str, object],
        links: RelationWriteScope | None,
    ) -> list[FieldFailure]:
        inverse = links.inverse if links else {}
        snapshot = record_candidate(definition, current, draft)
        errors: list[FieldFailure] = []
        for field in definition.fields:
            if (
                field.archived
                or not has_relation_write_rule(field)
                or (
                    links is not None
                    and links.edges_only
                    and field.key not in links.changed
                )
            ):
                continue
            edited = (
                field.key in links.changed
                if links is not None
                else not is_empty_value(draft.get(field.key))
            )
            state = RelationRuleState.resolve(field, snapshot, definition)
            present = not is_empty_value(draft.get(field.key))
            if (
                state.required
                and current is not None
                and (links is not None or field.key not in draft)
            ):
                # The locked edge set includes links outside the browser's visible
                # selection. A composed patch already applied its final delta.
                graph = await self._relations.graph()
                relation = graph.endpoint(definition.key, field.key)
                reverse = not (
                    relation.source.key == definition.key
                    and relation.spec.source_field == field.key
                )
                endpoint = RelationEndpoint(
                    relation, RecordReference(definition.key, current.id), reverse
                )
                present = await self._relations.has_links(endpoint)
            errors.extend(
                state.failures(
                    present=present, edited=edited, inverse=inverse.get(field.key)
                )
            )
        return errors

    async def _existing_relations(
        self,
        decision: RecordDecision,
        current: RecordResult,
        candidate: dict[str, object],
        conditions: tuple[FilterNode, ...],
    ) -> dict[str, object]:
        # A query may hide a linked row. A write must distinguish a missing
        # link from an inaccessible one, even when the submitted patch omits it.
        keys = {
            path.split(".")[0]
            for condition in iter_filters(conditions)
            for path in rule_dependencies(condition)
            if "." in path
            or readable_field(decision.definition, path).type in RELATION_TYPES
        } - candidate.keys()
        candidate = dict(candidate)
        anchor = RecordReference(current.object_key, current.id)
        for key in sorted(keys):
            scope = relation_filter_scope(decision, key)
            endpoint = RelationEndpoint(scope.relation, anchor, scope.reverse)
            targets = await self._relations.active_current(endpoint)
            items = [
                {"objectKey": target.object_key, "recordId": str(target.record_id)}
                if endpoint.polymorphic
                else str(target.record_id)
                for target in targets
            ]
            candidate[key] = items if endpoint.many else next(iter(items), None)
        return candidate
