"""Invalid transport input returns 422 without echoing request secrets."""

from http import HTTPStatus

from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import BaseModel

from mp_crm.api.error_handlers import install_error_handlers
from mp_crm.calculations.catalogue import CalculationCatalogue
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import fail_rule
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
