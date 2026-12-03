"""Optional hydration transport, coverage and aggregate output contracts."""

from dataclasses import replace
from datetime import UTC, datetime
from uuid import uuid4

import pytest
from pydantic import ValidationError

from mp_crm.api.access_schemas import (
    ExplicitRelationHydrationRequest,
    QueryRequest,
    RelationHydrationRequest,
    TableQueryRequest,
)
from mp_crm.api.auth_schemas import HydratedRecordResponse
from mp_crm.core.access.relation_hydration import (
    MAX_HYDRATED_ITEMS,
    MAX_HYDRATED_LIMIT,
    RelationHydration,
    bounded_preview_limit,
)
from mp_crm.records.errors import ValueValidationError
from mp_crm.records.models import RecordResult, ReferencePresentation, RelationPreview
from mp_crm.records.serialization import record_payload


@pytest.mark.parametrize(
    ("anchors", "fields", "requested", "expected"),
    [(50, 10, 2, 2), (1, 50, 50, 50), (100, 50, 50, 1), (50, 50, 50, 2)],
)
def test_aggregate_budget_covers_every_requested_field(
    anchors: int, fields: int, requested: int, expected: int
) -> None:
    limit = bounded_preview_limit(anchors, fields, requested)
    assert limit == expected
    assert anchors * fields * limit <= MAX_HYDRATED_ITEMS


@pytest.mark.parametrize(("anchors", "fields"), [(0, 50), (50, 0), (0, 0)])
def test_empty_workload_never_divides_by_zero(anchors: int, fields: int) -> None:
    assert bounded_preview_limit(anchors, fields, 50) == MAX_HYDRATED_LIMIT


@pytest.mark.parametrize("limit", [0, 51])
def test_forged_limits_are_rejected(limit: int) -> None:
    with pytest.raises(ValueValidationError, match="between 1 and 50"):
        RelationHydration(("targets",), limit)
    with pytest.raises(ValidationError):
        RelationHydrationRequest.model_validate({"fields": ["targets"], "limit": limit})


def test_oversized_or_duplicate_fields_are_not_silently_truncated() -> None:
    for fields in ([f"field{index}" for index in range(51)], ["targets", "targets"]):
        with pytest.raises(ValidationError):
            RelationHydrationRequest.model_validate({"fields": fields})
        with pytest.raises(ValueValidationError, match="distinct fields"):
            RelationHydration(tuple(fields))
    with pytest.raises(ValueValidationError, match="preview budget"):
        bounded_preview_limit(101, 50, 50)


def test_table_opt_in_and_card_explicit_selection_are_distinct() -> None:
    assert TableQueryRequest.model_validate({}).hydrate_relations is None
    table = TableQueryRequest.model_validate({"hydrateRelations": {"limit": 2}})
    assert table.hydrate_relations is not None
    assert table.hydrate_relations.options() == RelationHydration(None, 2)
    with pytest.raises(ValidationError):
        TableQueryRequest.model_validate({"hydrateRelations": {"fields": None}})
    with pytest.raises(ValidationError):
        ExplicitRelationHydrationRequest.model_validate({"limit": 50})
    card = ExplicitRelationHydrationRequest.model_validate_json(
        '{"fields":["targets"],"limit":50}'
    )
    assert card.options() == RelationHydration(("targets",), 50)
    assert (
        ExplicitRelationHydrationRequest.model_validate({"fields": []}).options().fields
        == ()
    )
    # The generic records/query endpoint does not acquire a second hydration surface.
    with pytest.raises(ValidationError):
        QueryRequest.model_validate({"hydrateRelations": {"fields": ["targets"]}})


@pytest.mark.parametrize("field", ["", "targets.secret", "$createdBy", "Upper", "a_b"])
def test_field_keys_use_applied_identifier_syntax(field: str) -> None:
    with pytest.raises(ValidationError):
        RelationHydrationRequest.model_validate({"fields": [field]})


def record() -> RecordResult:
    now = datetime(2026, 10, 5, tzinfo=UTC)
    return RecordResult(
        "Anchor", uuid4(), 7, now, now, None, {"name": "Anchor"}, "a" * 64
    )


def test_legacy_envelope_omits_new_decorations() -> None:
    row = record()
    assert "relationPreviews" not in record_payload(row)
    assert "referencePresentation" not in record_payload(row)
    response = HydratedRecordResponse.from_record(row).model_dump(by_alias=True)
    assert "relationPreviews" not in response
    assert "referencePresentation" not in response
    assert response["deletedAt"] is None


def test_empty_unavailable_and_unrequested_are_distinct_on_wire() -> None:
    row = record()
    empty = RelationPreview(
        items=(),
        total=0,
        complete=True,
        at_version=row.version,
        policy_revision=3,
        model_revision=row.model_revision,
        dependencies=("Target",),
    )
    row = replace(row, relation_previews={"targets": empty, "hidden": None})
    payload = HydratedRecordResponse.from_record(row).model_dump(by_alias=True)
    assert payload["relationPreviews"] == {
        "targets": {
            "items": [],
            "total": 0,
            "complete": True,
            "atVersion": 7,
            "policyRevision": 3,
            "modelRevision": "a" * 64,
            "dependencies": ["Target"],
        },
        "hidden": None,
    }


def test_embedded_minimal_envelope_keeps_no_recursive_hydration() -> None:
    row = record()
    target = replace(
        record(),
        object_key="Target",
        values={},
        reference_label="Published title",
        reference_presentation=ReferencePresentation("record", has_image=False),
    )
    preview = RelationPreview(
        items=(target,),
        total=2,
        complete=False,
        at_version=7,
        policy_revision=3,
        model_revision=row.model_revision,
        dependencies=("Target",),
    )
    payload = HydratedRecordResponse.from_record(
        replace(row, relation_previews={"targets": preview})
    ).model_dump(by_alias=True)
    assert payload["relationPreviews"] == {
        "targets": {
            "items": [record_payload(target) | {"referenceReadable": True}],
            "total": 2,
            "complete": False,
            "atVersion": 7,
            "policyRevision": 3,
            "modelRevision": "a" * 64,
            "dependencies": ["Target"],
        }
    }
