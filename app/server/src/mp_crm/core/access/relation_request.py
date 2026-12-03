"""Logical endpoint address and requested mutation, with no SQL dependencies."""

from dataclasses import dataclass
from uuid import UUID

from mp_crm.relations.models import RecordReference, RelationOperation


@dataclass(frozen=True, slots=True)
class RelationAddress:
    source: str
    key: str
    anchor: RecordReference
    reverse: bool = False


@dataclass(frozen=True, slots=True)
class RelationRequest:
    address: RelationAddress
    expected_version: int
    model_revision: str
    operation: RelationOperation
    target: RecordReference | None


@dataclass(frozen=True, slots=True)
class RelationReadSelection:
    record_ids: tuple[UUID, ...]
    expected_version: int
    model_revision: str
    policy_revision: int
