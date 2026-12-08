"""Immutable relation contracts; no SQL or per-business-object classes."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, Literal
from uuid import uuid5

from mp_crm.records.errors import value_error

if TYPE_CHECKING:
    from uuid import UUID

    from mp_crm.records.models import ObjectDefinition, RecordResult


def relation_identity(object_id: UUID, key: str) -> UUID:
    return uuid5(object_id, "relation:" + key)


type RelationKind = Literal[
    "one_to_one",
    "one_to_many",
    "many_to_one",
    "many_to_many",
    "polymorphic_to_one",
    "polymorphic_to_many",
]
POLYMORPHIC_RELATION_KINDS = frozenset({"polymorphic_to_one", "polymorphic_to_many"})
type RelationOperation = Literal["link", "unlink", "set"]


@dataclass(frozen=True, slots=True)
class RelationTargetEndpoint:
    object_key: str
    key: str
    field: str


@dataclass(frozen=True, slots=True)
class RelationSpec:
    key: str
    kind: RelationKind
    source_field: str
    target: str | None = None
    target_field: str | None = None
    allowed_targets: tuple[str, ...] = ()
    archived: bool = False
    task_contexts: bool = False
    target_key: str | None = None
    target_endpoints: tuple[RelationTargetEndpoint, ...] = ()
    inverse_generation: Literal["auto", "none"] = "auto"

    def inverse_key(self, object_key: str) -> str | None:
        if not self.polymorphic:
            return self.target_key if object_key == self.target else None
        return next(
            (
                item.key
                for item in self.target_endpoints
                if item.object_key == object_key
            ),
            None,
        )

    def inverse_field(self, object_key: str) -> str | None:
        if not self.polymorphic:
            return self.target_field if object_key == self.target else None
        return next(
            (
                item.field
                for item in self.target_endpoints
                if item.object_key == object_key
            ),
            None,
        )

    @property
    def shared_tags(self) -> bool:
        """A catalogue membership uses ordinary persisted many-to-many metadata."""
        return (
            self.kind == "many_to_many"
            and self.target == "Tag"
            and self.target_field is None
            and self.source_field == self.key
            and (self.key == "tags" or self.key.startswith("crmTags"))
        )

    @property
    def polymorphic(self) -> bool:
        return self.kind in POLYMORPHIC_RELATION_KINDS

    @property
    def source_many(self) -> bool:
        return self.kind in {"one_to_many", "many_to_many", "polymorphic_to_many"}

    @property
    def target_many(self) -> bool:
        return self.polymorphic or self.kind in {"many_to_one", "many_to_many"}


@dataclass(frozen=True, slots=True)
class RelationDefinition:
    id: UUID
    source: ObjectDefinition
    spec: RelationSpec
    targets: tuple[ObjectDefinition, ...]

    def target(self, key: str) -> ObjectDefinition:
        for item in self.targets:
            if item.key == key:
                return item
        message = "Relation target type is not allowed"
        raise value_error(message)


@dataclass(frozen=True, slots=True, order=True)
class RecordReference:
    object_key: str
    record_id: UUID


@dataclass(frozen=True, slots=True)
class RelationEndpoint:
    relation: RelationDefinition
    anchor: RecordReference
    reverse: bool = False

    @property
    def definition(self) -> ObjectDefinition:
        return (
            self.relation.target(self.anchor.object_key)
            if self.reverse
            else self.relation.source
        )

    @property
    def field(self) -> str | None:
        return (
            self.relation.spec.inverse_field(self.anchor.object_key)
            if self.reverse
            else self.relation.spec.source_field
        )

    @property
    def polymorphic(self) -> bool:
        """Only the forward side selects records from multiple object types."""
        return self.relation.spec.polymorphic and not self.reverse

    @property
    def many(self) -> bool:
        return (
            self.relation.spec.target_many
            if self.reverse
            else self.relation.spec.source_many
        )


@dataclass(frozen=True, slots=True)
class RelationChange:
    anchor: RecordResult
    changed: bool
    changed_fields: frozenset[str] = frozenset()
    # Only the anchor is returned publicly; hidden inverse records are not disclosed.
