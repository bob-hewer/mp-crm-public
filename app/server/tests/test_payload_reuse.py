"""Wire reuse never substitutes policy, model, version or projection coverage."""

from dataclasses import replace
from uuid import uuid4

import pytest
from pydantic import ValidationError

from mp_crm.api.access_schemas import TableQueryRequest
from mp_crm.api.presentation_schemas import CalendarRequest, KanbanBoardRequest
from mp_crm.calculations.specs import CalculationSpec
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.models import PolicyState
from mp_crm.presentation.payload_reuse import (
    KnownRecord,
    KnownRecords,
    PayloadReuse,
    payload_revision,
)
from tests.test_effective_acl_cache import definition_with_fields


@pytest.mark.parametrize(
    "negative", [None, "policy", "model", "version", "fields", "computed", "clock"]
)
def test_exact_known_values_only(negative: str | None) -> None:
    definition = definition_with_fields(2)
    if negative == "computed":
        definition = replace(
            definition,
            fields=tuple(
                replace(field, calculation=CalculationSpec("formula", expression="1"))
                for field in definition.fields
            ),
        )
    decision = RecordDecision(
        definition, PolicyState(1, ()), administrator=True, model_revision="model"
    )
    identity = uuid4()
    known = KnownRecords(
        2 if negative == "policy" else 1,
        "stale" if negative == "model" else "model",
        payload_revision(decision),
        (
            KnownRecord(
                identity,
                2 if negative == "version" else 1,
                frozenset() if negative == "fields" else frozenset({"name", "extra"}),
            ),
        ),
    )
    payload: dict[str, object] = {
        "id": str(identity),
        "version": 1,
        "values": {"name": "Current"},
        "presentationColor": "#123456",
    }
    if negative == "clock":
        payload["presentationRules"] = [{"clock": "now"}]
    result = PayloadReuse(decision, known).project(payload)
    if negative:
        assert result is payload
    else:
        assert result == {
            "id": str(identity),
            "version": 1,
            "reuseValues": True,
            "reusedFields": ["name"],
            "presentationColor": "#123456",
        }
        assert payload["values"] == {"name": "Current"}


def test_recreated_field_identity_rejects_same_model_policy_and_record_version() -> (
    None
):
    definition = definition_with_fields(2)
    decision = RecordDecision(
        definition, PolicyState(1, ()), administrator=True, model_revision="same"
    )
    identity = uuid4()
    known = KnownRecords(
        1,
        "same",
        payload_revision(decision),
        (KnownRecord(identity, 1, frozenset({"name"})),),
    )
    recreated = replace(
        definition,
        fields=tuple(replace(field, id=uuid4()) for field in definition.fields),
    )
    current = replace(decision, definition=recreated)
    payload: dict[str, object] = {
        "id": str(identity),
        "version": 1,
        "values": {"name": "New default"},
    }
    assert PayloadReuse(current, known).project(payload) is payload


@pytest.mark.parametrize(
    "request_model", [TableQueryRequest, KanbanBoardRequest, CalendarRequest]
)
@pytest.mark.parametrize(
    "invalid", ["policy", "version", "duplicate", "fields", "extra"]
)
def test_all_presentations_share_fail_closed_known_record_dto(
    request_model: type[TableQueryRequest | KanbanBoardRequest | CalendarRequest],
    invalid: str,
) -> None:
    row: dict[str, object] = {"id": str(uuid4()), "version": 1, "fields": ["name"]}
    proof: dict[str, object] = {
        "policyRevision": 1,
        "modelRevision": "model",
        "payloadRevision": "fields",
        "items": [row],
    }
    if invalid == "policy":
        proof["policyRevision"] = -1
    elif invalid == "version":
        row["version"] = True
    elif invalid == "duplicate":
        proof["items"] = [row, row]
    elif invalid == "fields":
        row["fields"] = [1]
    else:
        proof["unexpected"] = "not allowed"
    body: dict[str, object] = {"knownRecords": proof}
    if request_model is CalendarRequest:
        body.update(
            {"start": "2026-10-01T00:00:00Z", "endExclusive": "2026-11-01T00:00:00Z"}
        )
    with pytest.raises(ValidationError):
        request_model.model_validate(body)
