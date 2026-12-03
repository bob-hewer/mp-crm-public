"""Wire UUIDs must work without weakening strict relation command validation."""

from http import HTTPStatus
from uuid import UUID, uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import ValidationError

from mp_crm.api.relation_schemas import (
    ReferenceRequest,
    RelationMutationRequest,
    RelationQueryRequest,
)

MODEL_REVISION = "a" * 64


def _reference() -> dict[str, object]:
    return {"objectKey": "Task", "recordId": str(uuid4())}


def test_reference_accepts_wire_uuid_with_python_validation() -> None:
    record_id = uuid4()
    parsed = ReferenceRequest.model_validate(
        {"objectKey": "Task", "recordId": str(record_id)}
    )
    assert parsed.record_id == record_id
    assert parsed.reference().record_id == record_id
    assert parsed.reference().object_key == "Task"


@pytest.mark.parametrize(
    "value",
    [None, True, 1, 1.5, "", "not-a-uuid", [], {}, {"id": "x"}],
    ids=["null", "bool", "int", "float", "empty", "text", "array", "object", "nested"],
)
def test_reference_rejects_invalid_uuid(value: object) -> None:
    with pytest.raises(ValidationError):
        ReferenceRequest.model_validate({"objectKey": "Task", "recordId": value})


def test_reference_does_not_accept_undeclared_properties() -> None:
    with pytest.raises(ValidationError):
        ReferenceRequest.model_validate(_reference() | {"actorId": str(uuid4())})
    with pytest.raises(ValidationError):
        ReferenceRequest.model_validate(
            {"object_key": "Task", "record_id": str(uuid4())}
        )


def test_query_and_mutation_keep_typed_anchor_and_target() -> None:
    anchor, target = _reference(), _reference()
    mutation = RelationMutationRequest.model_validate(
        {
            "anchor": anchor,
            "target": target,
            "expectedVersion": 1,
            "modelRevision": MODEL_REVISION,
        }
    )
    query = RelationQueryRequest.model_validate({"anchor": anchor})
    assert mutation.target is not None
    assert mutation.anchor.record_id == query.anchor.record_id
    assert mutation.anchor.record_id == UUID(str(anchor["recordId"]))
    assert mutation.target.record_id == UUID(str(target["recordId"]))
    assert mutation.direction == "forward"
    cleared = RelationMutationRequest.model_validate(
        {
            "anchor": anchor,
            "target": None,
            "expectedVersion": 1,
            "modelRevision": MODEL_REVISION,
        }
    )
    assert cleared.target is None


@pytest.mark.parametrize(
    "extra",
    [
        {"expectedVersion": "1"},
        {"expectedVersion": True},
        {"expectedVersion": 0},
        {"expectedVersion": 1.0},
        {"direction": "FORWARD"},
        {"actorId": "00000000-0000-4000-8000-000000000001"},
    ],
)
def test_mutation_keeps_strict_version_direction_and_extra_keys(
    extra: dict[str, object],
) -> None:
    document = {
        "anchor": _reference(),
        "expectedVersion": 1,
        "modelRevision": MODEL_REVISION,
    } | extra
    with pytest.raises(ValidationError):
        RelationMutationRequest.model_validate(document)


def test_relation_reference_accepts_uuid_in_a_fastapi_json_body() -> None:
    app = FastAPI()

    @app.post("/reference")
    def echo(payload: RelationMutationRequest) -> dict[str, object]:
        return {
            "recordId": str(payload.anchor.record_id),
            "version": payload.expected_version,
        }

    anchor = _reference()
    with TestClient(app) as client:
        response = client.post(
            "/reference",
            json={
                "anchor": anchor,
                "expectedVersion": 1,
                "modelRevision": MODEL_REVISION,
            },
        )
        assert response.status_code == HTTPStatus.OK
        assert response.json() == {"recordId": anchor["recordId"], "version": 1}
        invalid = client.post(
            "/reference", json={"anchor": anchor, "expectedVersion": "1"}
        )
        assert invalid.status_code == HTTPStatus.UNPROCESSABLE_CONTENT
