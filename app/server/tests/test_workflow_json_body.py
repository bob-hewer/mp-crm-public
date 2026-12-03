"""Structured body values retain their JSON types on the actual wire boundary."""

import json

import pytest
from pydantic import JsonValue

from mp_crm.core.workflows.http_models import HttpStep
from mp_crm.core.workflows.http_validation import prepare_http_request
from mp_crm.core.workflows.values import resolve


@pytest.mark.parametrize(
    "value",
    [
        {
            "invoice": {
                "amount": "13500.75",
                "items": [None, False, 0, ""],
                "owner": {"$ref": "input.owner"},
            }
        },
        [None, False, 0, "", {"nested": [1, 2]}],
        '{"intentional":"string"}',
    ],
)
def test_body_bytes_keep_structure_after_reference_resolution(value: JsonValue) -> None:
    body = resolve(value, {"input": {"owner": "owner-id"}})
    _, headers, content = prepare_http_request(
        HttpStep(url="https://example.test/", method="POST", body=body),
        frozenset({"https://example.test"}),
        "json-body",
    )
    assert content is not None
    assert json.loads(content) == body
    assert headers["Content-Type"] == "application/json"
