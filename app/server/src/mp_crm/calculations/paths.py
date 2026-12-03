"""Resolve bounded, concrete metadata paths without database access."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

from mp_crm.calculations.errors import CalculationError
from mp_crm.records.field_catalogue import readable_field

if TYPE_CHECKING:
    from mp_crm.records.models import ObjectDefinition
    from mp_crm.relations.graph import RelationGraph
    from mp_crm.relations.models import RelationDefinition

MAX_RELATION_HOPS = 2


@dataclass(frozen=True, slots=True)
class PathStep:
    object_key: str
    field_key: str
    target_key: str
    relation: RelationDefinition
    reverse: bool
    many: bool


@dataclass(frozen=True, slots=True)
class CalculationPath:
    source_key: str
    steps: tuple[PathStep, ...]
    target_key: str
    field_key: str | None

    @property
    def many(self) -> bool:
        return any(step.many for step in self.steps)

    @property
    def dependencies(self) -> tuple[tuple[str, str], ...]:
        endpoints = tuple((step.object_key, step.field_key) for step in self.steps)
        endpoints += tuple(
            (step.relation.source.key, step.relation.spec.source_field)
            for step in self.steps
        )
        endpoints += tuple(
            (target, field)
            for step in self.steps
            for target in (step.object_key if step.reverse else step.target_key,)
            if (field := step.relation.spec.inverse_field(target)) is not None
        )
        terminal = (
            () if self.field_key is None else ((self.target_key, self.field_key),)
        )
        return endpoints + terminal


def resolve_path(
    definitions: dict[str, ObjectDefinition],
    graph: RelationGraph,
    source: str,
    path: str,
    *,
    collection: bool = False,
) -> CalculationPath:
    parts = path.split(".")
    if not parts or any(
        not part or not part.isascii() or not part.isidentifier() for part in parts
    ):
        error_message = "Calculation path must contain named metadata fields"
        raise CalculationError(error_message)
    # A forward polymorphic hop also consumes its concrete target qualifier.
    if len(parts) > MAX_RELATION_HOPS * 2 + (0 if collection else 1):
        error_message = "Calculation paths support at most two relation hops"
        raise CalculationError(error_message)
    current = source
    steps: list[PathStep] = []
    relation_parts = parts if collection else parts[:-1]
    index = 0
    while index < len(relation_parts):
        if len(steps) == MAX_RELATION_HOPS:
            error_message = "Calculation paths support at most two relation hops"
            raise CalculationError(error_message)
        key = relation_parts[index]
        field = definitions[current].field(key)
        if field.archived or field.type not in {"relation", "relation_many"}:
            error_message = "Calculation path requires an active relation"
            raise CalculationError(error_message)
        relation = graph.endpoint(current, key)
        reverse = not (
            relation.source.key == current and relation.spec.source_field == key
        )
        index += 1
        target, index = _path_target(relation, relation_parts, index, reverse=reverse)
        if steps and target == source:
            error_message = "A two-hop calculation cannot return to its source object"
            raise CalculationError(error_message)
        _require_active_target(definitions[source], definitions[target])
        many = relation.spec.target_many if reverse else relation.spec.source_many
        steps.append(PathStep(current, key, target, relation, reverse, many))
        current = target
    terminal = None if collection else parts[-1]
    if terminal is not None:
        field = readable_field(definitions[current], terminal)
        if field.archived or field.type in {"relation", "relation_many"}:
            error_message = "Calculation terminal must be an active value field"
            raise CalculationError(error_message)
    if collection and not any(step.many for step in steps):
        error_message = "COUNT requires a path to a collection"
        raise CalculationError(error_message)
    return CalculationPath(source, tuple(steps), current, terminal)


def _path_target(
    relation: RelationDefinition, parts: list[str], index: int, *, reverse: bool
) -> tuple[str, int]:
    if reverse:
        return relation.source.key, index
    if relation.spec.target is not None:
        return relation.spec.target, index
    if index == len(parts) or parts[index] not in {
        item.key for item in relation.targets
    }:
        message = (
            "Polymorphic calculation path requires an explicit allowed target object"
        )
        raise CalculationError(message)
    return parts[index], index + 1


def _require_active_target(source: ObjectDefinition, target: ObjectDefinition) -> None:
    if target.key == "Tag":
        error_message = "Shared tags are actor-visible filters, not calculation inputs"
        raise CalculationError(error_message)
    if target.archived and not source.archived:
        error_message = "Calculation cannot reference an archived object"
        raise CalculationError(error_message)
