"""Invalid transport input returns 422 without echoing request secrets."""

from http import HTTPStatus

import pytest
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient
from pydantic import BaseModel, field_validator
from starlette.exceptions import HTTPException
from starlette.types import Receive, Scope, Send

from mp_crm.api.backup_upload_guard import BackupUploadGuard
from mp_crm.api.error_handlers import install_error_handlers
from mp_crm.calculations.catalogue import CalculationCatalogue
from mp_crm.core.auth.errors import (
    ApiAuthenticationRequiredError,
    CsrfTokenRejectedError,
)
from mp_crm.core.configuration.errors import ConfigurationInvalidError
from mp_crm.core.identity.errors import IdentityValidationError
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import UniqueSetProtectedError, fail_rule
from tests.test_calculations_metadata import scalar_document


class Input(BaseModel):
    expected_version: int


def test_request_validation_is_safe_and_does_not_raise_in_handler() -> None:
    app = FastAPI()
    install_error_handlers(app)

    @app.post("/validate")
    def validate(value: Input) -> dict[str, int]:
        return {"version": value.expected_version}

    response = TestClient(app).post(
        "/validate", json={"expected_version": "private-secret"}
    )
    assert response.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
    assert response.json()["error"]["code"] == "VALIDATION_FAILED"
    assert "expected_version" in response.text
    assert response.json()["error"]["details"]["validationReasons"] == [
        "expected_version: Expected an integer"
    ]
    assert response.json()["error"]["details"]["validationMessages"] == [
        {
            "key": "apiValidationInteger",
            "values": [],
            "row": None,
            "field": "expected_version",
        }
    ]
    assert "private-secret" not in response.text


def test_protected_unique_set_reports_its_fields() -> None:
    app = FastAPI()
    install_error_handlers(app)

    @app.post("/validate")
    def validate() -> None:
        raise UniqueSetProtectedError(("assignee",))

    response = TestClient(app).post("/validate")
    assert response.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
    error = response.json()["error"]
    assert error["code"] == "UNIQUE_SET_PROTECTED"
    assert error["title"] == "Validation error"
    assert error["severity"] == "error"
    assert error["description"] == error["message"]
    assert "assignee" in error["message"]
    assert error["details"] == {
        "fields": ["assignee"],
        "validationMessage": {
            "key": "uniqueSetProtectedFields",
            "values": ["assignee"],
            "row": None,
            "field": "indexes",
        },
    }


@pytest.mark.parametrize(
    ("members", "reason", "affected"),
    [
        (["name", "ghostField"], "indexUnknownField", ["ghostField"]),
        (["name", "name"], "indexRepeatedField", ["name"]),
        ([], "indexEmptyFields", []),
        (["name", "private-unsafe-input!"], "indexInvalidMember", []),
    ],
)
def test_invalid_set_identifies_the_rejected_input(
    members: list[str], reason: str, affected: list[str]
) -> None:
    app = FastAPI()
    install_error_handlers(app)

    @app.post("/validate")
    def validate() -> None:
        document = scalar_document()
        document["indexes"] = [{"key": "uniqueLine", "unique": True, "fields": members}]
        parse_definition(document)

    response = TestClient(app).post("/validate")
    assert response.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
    error = response.json()["error"]
    assert error["code"] == "UNIQUE_SET_INVALID"
    assert error["description"] == error["message"]
    assert error["details"] == {
        "fields": affected,
        "validationMessage": {
            "key": reason,
            "values": [", ".join(affected)] if affected else [],
            "row": None,
            "field": "indexes",
        },
    }
    assert all(field in error["message"] for field in affected)
    assert "private-unsafe-input" not in response.text


class NestedInput(BaseModel):
    attributes: dict[str, int]
    label: str

    @field_validator("label")
    @classmethod
    def reject_label(cls, value: str) -> str:
        message = f"Rejected: {value}"
        raise ValueError(message)


def test_request_validation_redacts_nested_keys_and_validator_values() -> None:
    app = FastAPI()
    install_error_handlers(app)

    @app.post("/validate")
    def validate(value: NestedInput) -> dict[str, int]:
        return value.attributes

    response = TestClient(app).post(
        "/validate",
        json={"attributes": {"private-key": "invalid"}, "label": "private-value"},
    )
    assert response.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
    error = response.json()["error"]
    assert error["code"] == "VALIDATION_FAILED"
    reasons = [
        "attributes: Expected an integer",
        "label: Invalid request value",
    ]
    assert error["message"] == "; ".join(reasons)
    assert error["details"]["validationReasons"] == reasons
    messages = error["details"]["validationMessages"]
    assert [(item["key"], item["field"]) for item in messages] == [
        ("apiValidationInteger", "attributes"),
        ("apiValidationGeneral", "label"),
    ]
    assert "private-" not in response.text


def test_domain_field_rule_is_copyable_without_the_submitted_value() -> None:
    app = FastAPI()
    install_error_handlers(app)

    @app.post("/validate")
    def validate(value: Input) -> None:
        if value.expected_version < 1:
            fail_rule("is below its minimum", field="expected_version")

    response = TestClient(app).post("/validate", json={"expected_version": -923})
    assert response.json()["error"]["details"]["validationReasons"] == [
        "Field 'expected_version' is below its minimum"
    ]
    assert response.json()["error"]["details"]["validationMessages"] == [
        {
            "key": "apiValidationBelowMinimum",
            "values": [],
            "row": None,
            "field": "expected_version",
        }
    ]
    error = response.json()["error"]
    assert error["title"] == "Validation error"
    assert error["severity"] == "error"
    assert error["description"] == error["message"]
    assert "-923" not in response.text


def test_calculation_validation_identifies_the_field_without_its_expression() -> None:
    app = FastAPI()
    install_error_handlers(app)

    @app.post("/validate")
    def validate() -> None:
        document = scalar_document({"enabled": True, "expression": '"private-value"'})
        CalculationCatalogue((parse_definition(document),))

    response = TestClient(app).post("/validate")
    assert response.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
    error = response.json()["error"]
    assert error["message"] == "Formula result type differs from the field type"
    assert error["details"] == {
        "configurationObjectKey": "CalcScalar",
        "configurationFieldKey": "total",
        "configurationFieldSection": "formula",
    }
    assert "private-value" not in response.text


@pytest.mark.parametrize(
    ("failure", "status", "code", "stage"),
    [
        (
            IdentityValidationError("private-stack-details"),
            422,
            "VALIDATION_FAILED",
            "authorize",
        ),
        (
            ConfigurationInvalidError("private-stack-details"),
            422,
            "CONFIGURATION_INVALID",
            "authorize",
        ),
        (
            RuntimeError("private-stack-details"),
            500,
            "INTERNAL_ERROR",
            "authorize",
        ),
        (
            ApiAuthenticationRequiredError(),
            401,
            "AUTHENTICATION_REQUIRED",
            "authorize",
        ),
        (
            CsrfTokenRejectedError(),
            403,
            "CSRF_TOKEN_REJECTED",
            "authorize",
        ),
        (
            HTTPException(413, detail="private-stack-details"),
            413,
            "REQUEST_REJECTED",
            "downstream",
        ),
    ],
)
def test_backup_guard_does_not_expose_exception_details(
    failure: Exception, status: int, code: str, stage: str
) -> None:
    async def authorize(_request: Request) -> None:
        if stage == "authorize":
            raise failure

    async def downstream(_scope: Scope, _receive: Receive, _send: Send) -> None:
        if stage == "downstream":
            raise failure
        pytest.fail("Rejected upload reached the application")

    response = TestClient(BackupUploadGuard(downstream, authorize)).post(
        "/api/admin/backup/preview", content=b""
    )
    assert response.status_code == status
    assert response.json()["error"]["code"] == code
    assert "private-stack-details" not in response.text
    if isinstance(failure, ApiAuthenticationRequiredError):
        assert response.headers["WWW-Authenticate"] == "Bearer"
