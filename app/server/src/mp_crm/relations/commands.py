"""Relation mutation input, independent of transport and SQLAlchemy."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from uuid import UUID

    from mp_crm.relations.models import (
        RecordReference,
        RelationEndpoint,
        RelationOperation,
    )


@dataclass(frozen=True, slots=True)
class RelationMutation:
    endpoint: RelationEndpoint
    expected_version: int
    operation: RelationOperation
    target: RecordReference | None
    initial: bool = False
    actor_id: UUID | None = None
