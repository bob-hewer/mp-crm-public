"""Shared contracts for generating and explicitly filling record fields."""

import hashlib
import json
from dataclasses import dataclass
from datetime import datetime
from uuid import UUID

from mp_crm.records.models import FieldDefinition

MAX_GENERATED_FILL_SIZE = 100


@dataclass(frozen=True, slots=True)
class GeneratedFieldFillBatch:
    processed: int
    after: tuple[datetime, UUID] | None
    done: bool


def generated_field_fingerprint(field: FieldDefinition) -> str:
    source = json.dumps(
        [field.type, field.config], sort_keys=True, separators=(",", ":")
    )
    return hashlib.sha256(source.encode()).hexdigest()
