"""Shared contracts for generating and explicitly filling record fields."""

import hashlib
import json
from dataclasses import dataclass
from datetime import datetime
from typing import TypedDict
from uuid import UUID

from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.fields.catalogue import BIGINT_MAX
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


class NumberCounterState(TypedDict):
    last_value: int
    reserved_floor: int
    reserved_end: int
    last_backfill_value: int


def number_counter_state(raw: object) -> NumberCounterState | None:
    if not is_string_object(raw) or raw.keys() != NumberCounterState.__required_keys__:
        return None
    last = raw["last_value"]
    floor = raw["reserved_floor"]
    end = raw["reserved_end"]
    used = raw["last_backfill_value"]
    if (
        type(last) is not int
        or type(floor) is not int
        or type(end) is not int
        or type(used) is not int
        or not -1 <= floor <= used <= end <= last <= BIGINT_MAX
    ):
        return None
    return NumberCounterState(
        last_value=last,
        reserved_floor=floor,
        reserved_end=end,
        last_backfill_value=used,
    )


def merge_number_counter_state(
    incoming: NumberCounterState, installed: NumberCounterState
) -> NumberCounterState:
    if installed["last_value"] == installed["reserved_floor"] <= incoming["last_value"]:
        return incoming
    if incoming["last_value"] == incoming["reserved_floor"] <= installed["last_value"]:
        return installed
    end = max(incoming["reserved_end"], installed["reserved_end"])
    floor = min(incoming["reserved_floor"], installed["reserved_floor"])
    # Divergent reservations can overlap assigned values on the other side.
    # Spend the rest of the reserved ranges and carry on above both counters.
    used = end
    if (
        incoming["reserved_floor"] == installed["reserved_floor"]
        and incoming["reserved_end"] == installed["reserved_end"]
    ):
        used = max(incoming["last_backfill_value"], installed["last_backfill_value"])
    return NumberCounterState(
        last_value=max(incoming["last_value"], installed["last_value"]),
        reserved_floor=floor,
        reserved_end=end,
        last_backfill_value=used,
    )
