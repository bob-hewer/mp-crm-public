"""OpenAPI representation of the shared public error envelope."""

from copy import deepcopy
from typing import cast

ERROR_SCHEMA: dict[str, object] = {
    "type": "object",
    "properties": {
        "error": {
            "type": "object",
            "properties": {
                "code": {"type": "string"},
                "message": {"type": "string"},
                "correlationId": {"type": "string"},
                "humanCode": {"type": "string", "pattern": "^[EW][0-9]{3}$"},
                "title": {"type": "string"},
                "description": {"type": "string"},
                "severity": {"type": "string", "enum": ["warning", "error"]},
                "details": {"type": "object", "additionalProperties": True},
            },
            "required": [
                "code",
                "message",
                "correlationId",
                "humanCode",
                "title",
                "description",
                "severity",
            ],
            "additionalProperties": False,
        }
    },
    "required": ["error"],
    "additionalProperties": False,
}

_STATUSES = {
    "400": "Request headers or transport input are invalid",
    "401": "Authentication is required or credentials are invalid",
    "403": "Authorization, Origin or CSRF validation failed",
    "404": "Requested resource was not found",
    "409": "State conflicts; MODEL_VERSION_CONFLICT requires refreshing metadata",
    "410": "Detailed execution history or record retention has expired",
    "413": "Request body is too large",
    "422": "Request or operation validation failed",
    "500": "Unexpected operation failure",
    "503": "Required service is temporarily unavailable",
}


def document_errors(
    paths: dict[str, dict[str, object]], schemas: dict[str, object]
) -> None:
    schemas["MpApiError"] = deepcopy(ERROR_SCHEMA)
    for path, methods in paths.items():
        for method, raw in methods.items():
            if method not in {
                "get",
                "post",
                "put",
                "patch",
                "delete",
                "head",
                "options",
            }:
                continue
            operation = cast("dict[str, object]", raw)
            responses = cast("dict[str, object]", operation.setdefault("responses", {}))
            for status, description in _STATUSES.items():
                responses[status] = _response(description)
            if path == "/api/auth/login":
                responses["429"] = _response("Too many login attempts") | {
                    "headers": {
                        "Retry-After": {
                            "description": "Seconds before the next permitted attempt",
                            "required": True,
                            "schema": {"type": "integer", "minimum": 1},
                        }
                    }
                }


def _response(description: str) -> dict[str, object]:
    return {
        "description": description,
        "content": {
            "application/json": {"schema": {"$ref": "#/components/schemas/MpApiError"}}
        },
        "headers": {
            "X-Request-ID": {
                "description": "Correlation ID matching error.correlationId",
                "schema": {"type": "string"},
            },
            "Cache-Control": {"schema": {"type": "string"}},
        },
    }
