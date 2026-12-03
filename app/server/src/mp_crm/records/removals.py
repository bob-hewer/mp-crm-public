"""Explicit server-authorized removals for one schema publication."""

from dataclasses import dataclass
from uuid import UUID


@dataclass(frozen=True, slots=True)
class SchemaRemovals:
    objects: frozenset[UUID] = frozenset()
    relations: frozenset[UUID] = frozenset()
    active_fields: bool = False
    empty_schedule_fields: frozenset[UUID] = frozenset()
    inverse_fields: frozenset[UUID] = frozenset()


NO_REMOVALS = SchemaRemovals()
