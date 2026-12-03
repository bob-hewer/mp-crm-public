"""HTTP authoring rows share the resolved, typed HTTP wire contract."""

import json

import pytest
from pydantic import JsonValue

from mp_crm.core.execution.errors import ExecutionValidationError
from mp_crm.core.workflows.http_models import build_http_step
from mp_crm.core.workflows.http_validation import prepare_http_request
from mp_crm.core.workflows.values import resolve


def test_dynamic_keys_and_values_keep_body_types_and_header_idempotency() -> None:
    config: dict[str, JsonValue] = {
        "url": "https://example.test/hook",
        "method": "POST",
        "headerEntries": [
            {"key": {"$ref": "input.header"}, "value": {"$ref": "input.token"}},
        ],
        "bodyEntries": [
            {"key": {"$ref": "input.key"}, "value": {"$ref": "input.values"}},
            {"key": "active", "value": False},
            {"key": "zero", "value": 0},
            {"key": "empty", "value": ""},
            {"key": "unset", "value": None},
        ],
    }
    resolved = resolve(
        config,
        {
            "input": {
                "header": "X-Customer",
                "token": "customer",
                "key": "items",
                "values": [0, False, None],
            }
        },
    )
    assert isinstance(resolved, dict)
    step = build_http_step(resolved)
    _, headers, content = prepare_http_request(
        step, frozenset({"https://example.test"}), "stable"
    )
    assert headers["X-Customer"] == "customer"
    assert headers["Idempotency-Key"] == "stable"
    assert content is not None
    assert json.loads(content) == {
        "items": [0, False, None],
        "active": False,
        "zero": 0,
        "empty": "",
        "unset": None,
    }


@pytest.mark.parametrize(
    ("name", "entries"),
    [
        (
            "headerEntries",
            [{"key": "X-Test", "value": "one"}, {"key": "x-test", "value": "two"}],
        ),
        ("bodyEntries", [{"key": "x", "value": 1}, {"key": "x", "value": 2}]),
        ("headerEntries", [{"key": "", "value": "one"}]),
        ("bodyEntries", [{"key": " ", "value": 1}]),
        ("headerEntries", [{"key": "X-Test", "value": 123}]),
        ("headerEntries", [{"key": "X-Test\r\nHost", "value": "one"}]),
        ("headerEntries", [{"key": "X-Test", "value": "one\r\ntwo"}]),
    ],
)
def test_invalid_or_duplicate_resolved_entries_are_rejected(
    name: str, entries: JsonValue
) -> None:
    with pytest.raises(ExecutionValidationError):
        prepare_http_request(
            build_http_step({"url": "https://example.test", name: entries}),
            frozenset({"https://example.test"}),
            "stable",
        )


def test_existing_dictionary_and_raw_body_stay_compatible() -> None:
    step = build_http_step(
        {
            "url": "https://example.test",
            "headers": {"X-Test": "one"},
            "body": [1, False],
        }
    )
    assert step.headers == {"X-Test": "one"}
    assert step.body == [1, False]


def test_rows_cannot_silently_overwrite_legacy_configuration() -> None:
    with pytest.raises(ExecutionValidationError):
        build_http_step(
            {
                "url": "https://example.test",
                "body": {"original": True},
                "bodyEntries": [],
            }
        )


def test_dynamic_headers_still_obey_the_existing_transport_policy() -> None:
    step = build_http_step(
        {
            "url": "https://example.test",
            "headerEntries": [{"key": "Authorization", "value": "secret"}],
        }
    )
    with pytest.raises(ExecutionValidationError, match="forbidden header"):
        prepare_http_request(step, frozenset({"https://example.test"}), "stable")
