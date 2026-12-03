"""Public error and query contracts, independent of a database fixture."""

from __future__ import annotations

import asyncio
import json
from datetime import UTC, datetime, timedelta
from http import HTTPStatus
from typing import cast

import pytest
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient
from pydantic import ValidationError
from sqlalchemy.exc import IntegrityError, SQLAlchemyError

from mp_crm.api.access_schemas import QueryRequest
from mp_crm.api.error_handlers import expected_error
from mp_crm.api.error_registry import ERROR_REGISTRY, classified_error
from mp_crm.api.field_editing_context import FieldEditingContextMiddleware
from mp_crm.api.openapi_values import query_schema, record_schema
from mp_crm.api.presentation_schemas import KanbanBoardRequest, KanbanCardsRequest
from mp_crm.core.auth.errors import (
    AuthenticationFailedError,
    AuthenticationRequiredError,
    CsrfRejectedError,
    CsrfTokenRejectedError,
    LoginRateLimitedError,
)
from mp_crm.core.configuration.backup_archive import (
    BackupDependencyError,
    dependency_issue,
)
from mp_crm.core.execution.errors import ExecutionHistoryExpiredError
from mp_crm.core.execution.replay_keys import (
    MAX_KEY_CLOCK_SKEW,
    REPLAY_RETENTION,
    replay_deadline,
)
from mp_crm.records.errors import (
    IdempotencyKeyExpiredError,
    ModelVersionConflictError,
    RecordNotFoundError,
    TrashRetentionExpiredError,
    ValueValidationError,
    VersionConflictError,
)
from tests.replay_support import replay_key


@pytest.mark.parametrize(
    ("error", "status", "code"),
    [
        (ModelVersionConflictError(), HTTPStatus.CONFLICT, "MODEL_VERSION_CONFLICT"),
        (VersionConflictError("Record changed"), HTTPStatus.CONFLICT, "CONFLICT"),
        (AuthenticationFailedError(), HTTPStatus.UNAUTHORIZED, "AUTHENTICATION_FAILED"),
        (
            AuthenticationRequiredError(),
            HTTPStatus.UNAUTHORIZED,
            "AUTHENTICATION_REQUIRED",
        ),
        (CsrfRejectedError(), HTTPStatus.FORBIDDEN, "AUTHORIZATION_DENIED"),
        (CsrfTokenRejectedError(), HTTPStatus.FORBIDDEN, "CSRF_TOKEN_REJECTED"),
        (RecordNotFoundError("Missing"), HTTPStatus.NOT_FOUND, "NOT_FOUND"),
        (TrashRetentionExpiredError(), HTTPStatus.GONE, "TRASH_RETENTION_EXPIRED"),
        (ExecutionHistoryExpiredError(), HTTPStatus.GONE, "EXECUTION_HISTORY_EXPIRED"),
        (
            ValueValidationError("Invalid query"),
            HTTPStatus.UNPROCESSABLE_CONTENT,
            "VALIDATION_FAILED",
        ),
        (LoginRateLimitedError(5), HTTPStatus.TOO_MANY_REQUESTS, "RATE_LIMITED"),
        (
            SQLAlchemyError("secret SQL input"),
            HTTPStatus.SERVICE_UNAVAILABLE,
            "SERVICE_UNAVAILABLE",
        ),
        (
            IntegrityError("secret SQL", {}, RuntimeError("hidden business value")),
            HTTPStatus.CONFLICT,
            "CONFLICT",
        ),
    ],
)
def test_typed_errors_share_safe_status_envelope(
    error: Exception, status: HTTPStatus, code: str
) -> None:
    request = Request({"type": "http", "state": {"correlation_id": "test-request"}})
    response = asyncio.run(expected_error(request, error))
    assert response.status_code == status
    body = bytes(response.body)
    payload = cast("dict[str, dict[str, object]]", json.loads(body))
    assert payload["error"]["code"] == code
    assert payload["error"]["correlationId"] == "test-request"
    assert payload["error"]["humanCode"] == ERROR_REGISTRY[code].human_code
    assert payload["error"]["title"] == ERROR_REGISTRY[code].title
    assert payload["error"]["description"] == ERROR_REGISTRY[code].description
    assert response.headers["x-request-id"] == "test-request"
    assert response.headers["cache-control"] == "no-store"
    assert "secret SQL" not in body.decode()
    assert "hidden business value" not in body.decode()
    if status == HTTPStatus.TOO_MANY_REQUESTS:
        assert response.headers["retry-after"] == "5"


def test_archive_error_only_exposes_typed_references() -> None:
    issue = dependency_issue(
        section="settings",
        entity="mp_task_board_list",
        identity="Project",
        field="crm_owner",
        reference={"unexpected": "private row contents"},
        expected="objectKey",
        reason="invalidReference",
    )
    request = Request({"type": "http", "state": {"correlation_id": "archive-request"}})
    response = asyncio.run(expected_error(request, BackupDependencyError([issue])))
    error = json.loads(bytes(response.body))["error"]
    assert response.status_code == HTTPStatus.UNPROCESSABLE_CONTENT
    assert error["code"] == "BACKUP_DEPENDENCY_INVALID"
    assert error["correlationId"] == "archive-request"
    assert error["details"]["issues"] == [issue]
    assert issue["identity"] == "Project"
    assert issue["reference"] is None
    assert b"private row contents" not in bytes(response.body)


@pytest.mark.parametrize(
    "schema", [QueryRequest, KanbanBoardRequest, KanbanCardsRequest]
)
@pytest.mark.parametrize(
    "payload",
    [
        {"sortDirection": "DESC"},
        {"sortDirection": "sideways"},
        {"sortDirection": "desc"},
        {"sortField": "", "sortDirection": "asc"},
        {"sortField": "x" * 64},
        {"filters": "secret invalid input"},
        {"filters": [1]},
        {"search": "x" * 201},
    ],
)
def test_transport_rejects_invalid_query_shapes(
    schema: type[QueryRequest | KanbanBoardRequest | KanbanCardsRequest],
    payload: dict[str, object],
) -> None:
    with pytest.raises(ValidationError):
        schema.model_validate(payload)


def test_query_document_advertises_search_and_four_group_levels() -> None:
    schema = query_schema(
        [
            {
                "key": "name",
                "type": "short_text",
                "sortable": True,
                "filterOperators": ["eq"],
                "valueSchema": {"type": "string"},
            }
        ],
        pagination=True,
    )
    properties = cast("dict[str, dict[str, object]]", schema["properties"])
    assert "search" in properties
    alternatives = cast("list[dict[str, object]]", properties["filters"]["anyOf"])
    items = cast("dict[str, object]", alternatives[1]["items"])
    for _ in range(4):
        nodes = cast("list[dict[str, object]]", items["oneOf"])
        group = cast("dict[str, object]", nodes[-1]["properties"])
        filters = cast("dict[str, object]", group["filters"])
        items = cast("dict[str, object]", filters["items"])
    leaves = cast("list[dict[str, object]]", items["oneOf"])
    assert len(leaves) == 1
    assert cast("dict[str, object]", leaves[0]["properties"])["field"] == {
        "const": "name"
    }


def test_projected_response_keeps_shared_envelope_fields() -> None:
    schema = record_schema(
        "Example",
        {"type": "object"},
        frozenset({"createdAt", "updatedAt", "createdBy", "updatedBy"}),
    )
    properties = cast("dict[str, object]", schema["properties"])
    assert {"modelRevision", "createdBy", "updatedBy", "relationPreviews"} <= (
        properties.keys()
    )
    assert {"modelRevision", "createdBy", "updatedBy"} <= set(
        cast("list[str]", schema["required"])
    )


def test_error_registry_has_unique_stable_codes_and_safe_unknown_fallback() -> None:
    codes = [value.human_code for value in ERROR_REGISTRY.values()]
    assert len(codes) == len(set(codes))
    for value in ERROR_REGISTRY.values():
        assert value.human_code.startswith("W" if value.severity == "warning" else "E")
    unknown = classified_error("FUTURE_CODE", "private debug data", "correlation")
    assert unknown["humanCode"] == "E999"
    assert unknown["severity"] == "error"
    assert "private debug data" not in str(unknown["description"])
    assert "private debug data" not in str(unknown["title"])


def test_key_expiry_and_clock_skew_boundaries() -> None:
    now = datetime.now(UTC).replace(microsecond=0)
    key = replay_key("boundary", issued_at=now)
    assert replay_deadline(key, now) == now + REPLAY_RETENTION
    assert (
        replay_deadline(key, now + REPLAY_RETENTION - timedelta(microseconds=1))
        == now + REPLAY_RETENTION
    )
    with pytest.raises(IdempotencyKeyExpiredError):
        replay_deadline(key, now + REPLAY_RETENTION)
    assert (
        replay_deadline(replay_key("skew", issued_at=now + MAX_KEY_CLOCK_SKEW), now)
        == now + MAX_KEY_CLOCK_SKEW + REPLAY_RETENTION
    )
    with pytest.raises(ValueValidationError):
        replay_deadline(
            replay_key(
                "future", issued_at=now + MAX_KEY_CLOCK_SKEW + timedelta(seconds=1)
            ),
            now,
        )
    assert replay_deadline("legacy-opaque", now) is None
    with pytest.raises(ValueValidationError):
        replay_deadline("v1.invalid", now)


def test_invalid_editing_header_uses_shared_safe_error_envelope() -> None:
    app = FastAPI()
    app.add_middleware(FieldEditingContextMiddleware)
    response = TestClient(app).get(
        "/", headers={"X-Field-Editing": "private-invalid-header"}
    )
    assert response.status_code == HTTPStatus.BAD_REQUEST
    error = response.json()["error"]
    assert error["code"] == "INVALID_EDIT_TOKENS"
    assert error["humanCode"] == "W205"
    assert error["correlationId"] == response.headers["x-request-id"]
    assert "private-invalid" not in response.text
