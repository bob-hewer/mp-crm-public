"""Optional wire-value reuse after current selection, authorization and decoration."""

from dataclasses import dataclass
from typing import TYPE_CHECKING
from uuid import UUID

from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.records.schema_plan import identity_digest

if TYPE_CHECKING:
    from mp_crm.core.access.decision import RecordDecision


MAX_KNOWN_RECORDS = 1000


@dataclass(frozen=True, slots=True)
class KnownRecord:
    id: UUID
    version: int
    fields: frozenset[str]


@dataclass(frozen=True, slots=True)
class KnownRecords:
    policy_revision: int
    model_revision: str
    payload_revision: str
    items: tuple[KnownRecord, ...]


class PayloadReuse:
    def __init__(self, decision: "RecordDecision", known: KnownRecords | None) -> None:
        self._known = (
            {str(item.id): item for item in known.items}
            if known is not None
            and len(known.items) <= MAX_KNOWN_RECORDS
            and known.policy_revision == decision.policy.revision
            and known.model_revision == decision.model_revision
            and known.payload_revision == payload_revision(decision)
            and not any(field.computed for field in decision.definition.fields)
            else {}
        )

    def project(self, payload: dict[str, object]) -> dict[str, object]:
        identity = payload.get("id", payload.get("recordId"))
        version = payload.get("version", payload.get("recordVersion"))
        known = self._known.get(identity) if isinstance(identity, str) else None
        values = payload.get("values")
        if (
            known is None
            or known.version != version
            or not is_string_object(values)
            or payload.get("presentationRules")
            or not values.keys() <= known.fields
        ):
            return payload
        return {
            **{key: value for key, value in payload.items() if key != "values"},
            "reuseValues": True,
            "reusedFields": list(values),
        }


def payload_revision(decision: "RecordDecision") -> str:
    return identity_digest((decision.definition,))
