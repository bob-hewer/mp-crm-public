"""Capture authorized current and persisted operands before a composed write."""

from collections.abc import Sequence
from dataclasses import replace
from datetime import UTC, datetime
from uuid import UUID

from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.dynamic_value_scope import dynamic_value_scope
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.relation_filter_scope import relation_filter_scope
from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.records import filter_expression
from mp_crm.records.codec import decode, encode
from mp_crm.records.dynamic_values import DynamicOperand
from mp_crm.records.errors import fail_value
from mp_crm.records.field_catalogue import (
    ENVELOPE_KEYS,
    RECORD_ID_FIELD,
    readable_field,
    record_field_value,
    record_field_values,
)
from mp_crm.records.filter_matcher import ConditionContext, ConditionSnapshot
from mp_crm.records.filters import DynamicFilter, FilterNode, iter_filters
from mp_crm.records.models import ObjectDefinition, RecordResult, ScalarValue
from mp_crm.records.projection import RecordProjection
from mp_crm.records.query import MAX_PAGE_SIZE
from mp_crm.records.reader import RecordReader
from mp_crm.records.selection import RelatedTo
from mp_crm.relations.models import RecordReference, RelationEndpoint
from mp_crm.relations.replacements import replacement_from_value

MAX_CONDITION_RELATIONS = 500


def record_candidate(
    definition: ObjectDefinition,
    current: RecordResult | None,
    draft: dict[str, object],
) -> dict[str, object]:
    values = (
        {
            key: encode(value)
            for key, value in record_field_values(current, definition).items()
        }
        if current
        else {}
    )
    if current is None:
        values.update(
            {
                field.key: field.default
                for field in definition.fields
                if field.has_default and not field.computed
            }
        )
        if RECORD_ID_FIELD in draft:
            values[RECORD_ID_FIELD] = draft[RECORD_ID_FIELD]
    declared = {field.key for field in definition.fields}
    return values | {
        key: value
        for key, value in draft.items()
        if key not in ENVELOPE_KEYS or key in declared
    }


class ConditionInputs:
    def __init__(self, reader: RecordReader) -> None:
        self.reader = reader

    async def capture(
        self,
        decision: RecordDecision,
        current: RecordResult | None,
        draft: dict[str, object],
        filters: Sequence[FilterNode],
    ) -> ConditionContext:
        decision.validate_query(tuple(filters), None)
        definition = decision.definition
        candidate = record_candidate(definition, current, draft)
        persisted = (
            {
                key: encode(value)
                for key, value in record_field_values(current, definition).items()
            }
            if current
            else {}
        )
        conditions = tuple(iter_filters(filters))
        relation_keys = {
            item.field
            for item in conditions
            if readable_field(definition, item.field).type
            in {"relation", "relation_many"}
        }
        paths = {
            item.operand.source_key: item
            for item in conditions
            if isinstance(item, DynamicFilter)
            and item.operand.path is not None
            and item.operand.source_key is not None
        }
        for item in conditions:
            if isinstance(item, DynamicFilter) and item.operand.expression is not None:
                for path in filter_expression.paths(item.operand.expression):
                    paths.setdefault(
                        path,
                        replace(
                            item,
                            operand=DynamicOperand(
                                path=path, expression=item.operand.expression
                            ),
                        ),
                    )
        for item in paths.values():
            path = item.operand.path
            if path is None:
                raise AssertionError
            if "." in path or readable_field(definition, path).type in {
                "relation",
                "relation_many",
            }:
                relation_keys.add(path.split(".")[0])
        previous_relations: dict[str, object] = {}
        current_relations: dict[str, object] = {}
        for key in sorted(relation_keys):
            previous = await self._relation(decision, current, key)
            previous_relations[key] = previous
            current_relations[key] = (
                await self._draft_relation(decision, key, draft[key])
                if key in draft
                else previous
            )
            if current is None and key not in draft:
                current_relations[key] = (
                    [] if definition.field(key).type == "relation_many" else None
                )
        current_sources = await self._sources(
            decision, candidate, current_relations, paths
        )
        previous_sources = await self._sources(
            decision, persisted, previous_relations, paths
        )
        return ConditionContext(
            now=datetime.now(UTC),
            actor_id=decision.actor_id,
            record_id=current.id if current else None,
            object_key=definition.key,
            current=ConditionSnapshot(
                candidate | current_relations, current_relations, current_sources
            ),
            persisted=ConditionSnapshot(
                persisted | previous_relations, previous_relations, previous_sources
            ),
        )

    async def _relation(
        self, decision: RecordDecision, current: RecordResult | None, key: str
    ) -> object:
        scope = relation_filter_scope(decision, key)
        many = decision.definition.field(key).type == "relation_many"
        if current is None:
            return [] if many else None
        targets = (scope.relation.source,) if scope.reverse else scope.relation.targets
        values: list[dict[str, object]] = []
        for target in targets:
            resolved = replace(decision, definition=target)
            if not resolved.allows("read"):
                continue
            selection = replace(
                resolved.selection("read"),
                related=RelatedTo(
                    scope.relation,
                    RecordReference(current.object_key, current.id),
                    scope.reverse,
                ),
            )
            for offset in range(0, MAX_CONDITION_RELATIONS + 1, MAX_PAGE_SIZE):
                rows = await self.reader.list(
                    target.key,
                    MAX_PAGE_SIZE,
                    offset,
                    selection=selection,
                    projection=RecordProjection(target.id, frozenset()),
                )
                values.extend(
                    {"objectKey": target.key, "recordId": str(row.id)} for row in rows
                )
                if len(values) > MAX_CONDITION_RELATIONS:
                    fail_value("Condition relation input exceeds 500 records")
                if len(rows) < MAX_PAGE_SIZE:
                    break
        return values if many else next(iter(values), None)

    async def _draft_relation(
        self, decision: RecordDecision, key: str, raw: object
    ) -> object:
        scope = relation_filter_scope(decision, key)
        targets = (scope.relation.source,) if scope.reverse else scope.relation.targets
        endpoint = RelationEndpoint(
            scope.relation,
            RecordReference(decision.definition.key, UUID(int=0)),
            scope.reverse,
        )
        replacement = replacement_from_value(endpoint, raw)
        if len(replacement.targets) > MAX_CONDITION_RELATIONS:
            fail_value("Condition relation input exceeds 500 records")
        for definition in targets:
            identities = tuple(
                item.record_id
                for item in replacement.targets
                if item.object_key == definition.key
            )
            if not identities:
                continue
            target = replace(decision, definition=definition)
            target.require("read")
            rows = await self._target_rows(target, identities, frozenset())
            if len(rows) != len(set(identities)):
                raise AccessDeniedError
        values: list[dict[str, object]] = [
            {"objectKey": item.object_key, "recordId": str(item.record_id)}
            for item in replacement.targets
        ]
        return (
            values
            if decision.definition.field(key).type == "relation_many"
            else next(iter(values), None)
        )

    async def _target_rows(
        self,
        decision: RecordDecision,
        identities: tuple[UUID, ...],
        fields: frozenset[UUID],
    ) -> list[RecordResult]:
        rows: list[RecordResult] = []
        for offset in range(0, len(identities), MAX_PAGE_SIZE):
            selected = identities[offset : offset + MAX_PAGE_SIZE]
            rows.extend(
                await self.reader.list(
                    decision.definition.key,
                    MAX_PAGE_SIZE,
                    0,
                    selection=replace(decision.selection("read"), record_ids=selected),
                    projection=RecordProjection(decision.definition.id, fields),
                )
            )
        return rows

    async def _sources(
        self,
        decision: RecordDecision,
        values: dict[str, object],
        relations: dict[str, object],
        paths: dict[str, DynamicFilter],
    ) -> dict[str, ScalarValue | tuple[ScalarValue, ...]]:
        result: dict[str, ScalarValue | tuple[ScalarValue, ...]] = {}
        for source_key, item in paths.items():
            path = item.operand.path
            if path is None:
                raise AssertionError
            scope = dynamic_value_scope(
                decision, item, expression_input=item.operand.expression is not None
            )
            if "." not in path:
                field = readable_field(decision.definition, path)
                raw = values.get(path)
                if field.type in {"relation", "relation_many"}:
                    raw_relation = relations.get(path)
                    result[source_key] = (
                        tuple(
                            value for value in raw_relation if is_string_object(value)
                        )
                        if is_object_array(raw_relation)
                        else raw_relation
                        if is_string_object(raw_relation)
                        else None
                    )
                    continue
                result[source_key] = decode(replace(field, required=False), raw)
                continue
            relation_key = path.split(".")[0]
            references = relations.get(relation_key)
            items = references if is_object_array(references) else [references]
            related_values: list[ScalarValue] = []
            target = replace(decision, definition=scope.definition)
            identities = tuple(
                UUID(str(reference["recordId"]))
                for reference in items
                if is_string_object(reference)
                and reference.get("objectKey") == target.definition.key
            )
            source = readable_field(target.definition, scope.field)
            rows = await self._target_rows(
                target,
                identities,
                frozenset() if source.storage == "envelope" else frozenset({source.id}),
            )
            if len(rows) != len(set(identities)):
                raise AccessDeniedError
            for row in rows:
                if source.type in {
                    "relation",
                    "relation_many",
                }:
                    raw_relation = await self._relation(target, row, scope.field)
                    raw = (
                        tuple(
                            value for value in raw_relation if is_string_object(value)
                        )
                        if is_object_array(raw_relation)
                        else raw_relation
                        if is_string_object(raw_relation)
                        else None
                    )
                else:
                    raw = record_field_value(row, scope.field)
                related_values.extend(raw if isinstance(raw, tuple) else (raw,))
            relation = scope.relation_scope
            many = relation is not None and (
                relation.relation.spec.target_many
                if relation.reverse
                else relation.relation.spec.source_many
            )
            result[source_key] = (
                tuple(related_values)
                if many
                or source.value_type
                in {
                    "multi_enum",
                    "string_array",
                    "multi_url",
                    "multi_email",
                    "multi_phone",
                    "relation_many",
                }
                else next(iter(related_values), None)
            )
        return result
