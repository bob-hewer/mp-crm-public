"""Validate all active members of a link against locked, authorized scalar inputs."""

from __future__ import annotations

from collections import defaultdict
from dataclasses import replace
from typing import TYPE_CHECKING
from uuid import UUID

from mp_crm.core.access.dynamic_value_scope import condition_scopes
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.relation_filter_scope import relation_filter_scope
from mp_crm.records.codec import decode
from mp_crm.records.condition_inputs import MAX_CONDITION_RELATIONS, record_candidate
from mp_crm.records.errors import fail_localized_value
from mp_crm.records.field_rules import rule_filters
from mp_crm.records.field_validation_metadata import (
    linked_rule_filters,
    linked_rule_target,
)
from mp_crm.records.filter_matcher import ConditionContext, matches_filters
from mp_crm.records.filters import DynamicFilter, iter_filters
from mp_crm.relations.models import RecordReference, RelationEndpoint
from mp_crm.relations.replacements import replacement_from_value

if TYPE_CHECKING:
    from mp_crm.core.access.decision import RecordDecision
    from mp_crm.orm.relations.repository import RelationRepository
    from mp_crm.records.condition_inputs import ConditionInputs
    from mp_crm.records.field_rules import FieldValidationRule
    from mp_crm.records.filters import FilterNode
    from mp_crm.records.models import RecordResult, ScalarValue
    from mp_crm.records.selection import DynamicValueScope


class RelatedValidation:
    def __init__(self, inputs: ConditionInputs, relations: RelationRepository) -> None:
        self.inputs = inputs
        self.relations = relations

    async def rejects(  # noqa: PLR0913 - owner, current draft and configured relation rule.
        self,
        owner: RecordDecision,
        current: RecordResult | None,
        draft: dict[str, object],
        key: str,
        rule: FieldValidationRule,
        *,
        applied_links: bool,
    ) -> bool:
        if rule.related_object is None:
            raise AssertionError
        if rule.on_enter is not None:
            gate = rule_filters(rule.on_enter, owner.definition, allow_left=True)
            context = await self.inputs.capture(owner, current, draft, gate)
            context = replace(context, reject_expression_errors=True)
            if not matches_filters(gate, {}, owner.definition, context) or (
                current is not None
                and matches_filters(
                    gate, {}, owner.definition, replace(context, input="persisted")
                )
            ):
                return False
        target = linked_rule_target(owner, key, rule.related_object)
        filters = linked_rule_filters(target, rule.invalid_when, owner)
        scope = relation_filter_scope(owner, key)
        endpoint = RelationEndpoint(
            scope.relation,
            RecordReference(
                owner.definition.key, current.id if current else UUID(int=0)
            ),
            scope.reverse,
        )
        if current is None or (not applied_links and key in draft):
            raw = draft.get(key, [] if endpoint.many else None)
            members = replacement_from_value(endpoint, raw).targets
        else:
            # The owner identity is locked. Include rows hidden by row-level ACL
            # when establishing membership, then require read access to each.
            members = (
                await self.relations.active_members_by_type(
                    (endpoint.anchor,), scope, target.definition.key
                )
            )[endpoint.anchor]
        ids = {ref for ref in members if ref.object_key == target.definition.key}
        if len(ids) > MAX_CONDITION_RELATIONS:
            fail_localized_value(
                "apiValidationLinkedLimit",
                f"Linked record validation exceeds {MAX_CONDITION_RELATIONS} records",
                MAX_CONDITION_RELATIONS,
            )
        if not ids:
            return False
        await self.relations.lock_records(ids, set())
        snapshot = record_candidate(owner.definition, current, draft)
        supplied: dict[str, ScalarValue] = {}
        for node in iter_filters(filters):
            if (
                isinstance(node, DynamicFilter)
                and node.operand.owner
                and node.operand.path
                and node.operand.source_key
            ):
                source = owner.definition.field(node.operand.path)
                supplied[node.operand.source_key] = decode(
                    replace(source, required=False), snapshot.get(source.key)
                )
        return await self._match_rows(target, ids, filters, supplied)

    async def _rows(
        self, decision: RecordDecision, identities: set[RecordReference], keys: set[str]
    ) -> dict[RecordReference, RecordResult]:
        rows = await self.inputs.target_rows(
            decision,
            tuple(ref.record_id for ref in sorted(identities)),
            frozenset(decision.definition.field(key).id for key in keys),
        )
        result = {RecordReference(row.object_key, row.id): row for row in rows}
        if result.keys() != identities:
            raise AccessDeniedError
        if any(keys.intersection(row.pending_calculations) for row in rows):
            fail_localized_value(
                "apiValidationLinkedPending",
                "A field used by linked record validation is awaiting recalculation",
            )
        return result

    async def _match_rows(
        self,
        decision: RecordDecision,
        members: set[RecordReference],
        filters: tuple[FilterNode, ...],
        supplied: dict[str, ScalarValue],
    ) -> bool:
        local: set[str] = set()
        nested: dict[str, DynamicValueScope] = {}
        for node in iter_filters(filters):
            local.add(node.field)
            if node.left is not None:
                local.update(node.left.paths)
            if not isinstance(node, DynamicFilter) or node.operand.owner:
                continue
            for source in condition_scopes(decision, node):
                if source.relation_scope is None:
                    local.add(source.field)
                else:
                    nested[node.operand.source_key or source.path] = source
        rows = await self._rows(decision, members, local)
        values = await self._sources(decision, members, nested)
        return any(
            matches_filters(
                filters,
                record_candidate(decision.definition, row, {}),
                decision.definition,
                ConditionContext(
                    sources=values[ref] | supplied, reject_expression_errors=True
                ),
            )
            for ref, row in rows.items()
        )

    async def _sources(
        self,
        decision: RecordDecision,
        members: set[RecordReference],
        sources: dict[str, DynamicValueScope],
    ) -> dict[RecordReference, dict[str, ScalarValue]]:
        result: dict[RecordReference, dict[str, ScalarValue]] = {
            ref: {} for ref in members
        }
        addresses: dict[tuple[RecordReference, str], RecordReference] = {}
        keys: dict[str, set[str]] = defaultdict(set)
        refs: dict[str, set[RecordReference]] = defaultdict(set)
        for path, source in sources.items():
            scope = source.relation_scope
            if scope is None:
                raise AssertionError
            key = source.definition.key
            keys[key].add(source.field)
            memberships = await self.relations.active_members_by_type(
                tuple(sorted(members)), scope, key
            )
            for ref, linked in memberships.items():
                result[ref][path] = None
                if linked and linked[0].object_key == key:
                    addresses[ref, path] = linked[0]
                    refs[key].add(linked[0])
        if addresses:
            # Lock shared source identities before reading their values. Under
            # READ COMMITTED this new SELECT observes a previous writer's commit.
            await self.relations.lock_records(set(addresses.values()), set())
        for key, identities in refs.items():
            target = next(
                source.definition
                for source in sources.values()
                if source.definition.key == key
            )
            rows = await self._rows(
                replace(decision, definition=target), identities, keys[key]
            )
            for (ref, path), linked in addresses.items():
                if linked.object_key == key:
                    result[ref][path] = rows[linked].values[sources[path].field]
        return result
