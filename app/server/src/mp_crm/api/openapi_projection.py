"""Combine generated static routes with actual metadata-driven record operations.

The input base is never mutated or cached with a user's field-level schema.
"""

import hashlib
import json
from copy import deepcopy
from typing import cast

from mp_crm.api.access_schemas import (
    CreateRecordRequest,
    RecordCreationRequest,
    UpdateValuesRequest,
)
from mp_crm.api.error_contract import document_errors
from mp_crm.api.openapi_values import query_schema, record_schema
from mp_crm.core.integrations.models import EVENT_TYPES
from mp_crm.records.field_catalogue import ENVELOPE_KEYS

PREFIX = "/api/records/{object_key}"
METHODS = frozenset({"get", "post", "put", "patch", "delete", "head", "options"})
_PURGE_PATHS = {"/trash/empty", "/trash/{record_id}/purge"}
_ACTION = {
    **{(suffix, "post"): "delete" for suffix in _PURGE_PATHS},
    ("", "post"): "create",
    ("/{record_id}", "patch"): "update",
    ("/{record_id}", "delete"): "delete",
    ("/{record_id}/archive", "post"): "archive",
    ("/{record_id}/restore", "post"): "restore",
    ("/{record_id}/delete", "post"): "delete",
    ("/delete-many", "post"): "delete",
}


def _request(operation: dict[str, object], name: str) -> None:
    operation["requestBody"] = {
        "required": True,
        "content": {
            "application/json": {"schema": {"$ref": "#/components/schemas/" + name}}
        },
    }


def _response(operation: dict[str, object], schema: dict[str, object]) -> None:
    responses = cast("dict[str, dict[str, object]]", operation["responses"])
    for status, response in responses.items():
        if status.startswith("2"):
            response["content"] = {"application/json": {"schema": schema}}


def _schemas(item: dict[str, object]) -> dict[str, object]:
    key = str(item["key"])
    prefix = "MpEntity_" + key + "_"
    values = cast("dict[str, dict[str, object]]", item["valuesSchemas"])
    create_model = CreateRecordRequest if key == "Task" else RecordCreationRequest
    create = create_model.model_json_schema(by_alias=True)
    patch = UpdateValuesRequest.model_json_schema(by_alias=True)
    for operation, mode in ((create, "create"), (patch, "patch")):
        operation.pop("$defs", None)
        properties = cast("dict[str, dict[str, object]]", operation["properties"])
        properties["values"] = deepcopy(values[mode])
        properties["modelRevision"]["const"] = item["modelRevision"]
    fields = cast("list[dict[str, object]]", item["fields"])
    envelope_fields = frozenset(
        str(field["key"]) for field in fields if field["key"] in ENVELOPE_KEYS
    )
    trash = record_schema(key, values["read"], envelope_fields)
    cast("dict[str, object]", trash["properties"])["purgeAt"] = {
        "type": "string",
        "format": "date-time",
    }
    cast("list[str]", trash["required"]).append("purgeAt")
    return {
        prefix + "Record": record_schema(key, values["read"], envelope_fields),
        prefix + "TrashRecord": trash,
        prefix + "Create": create,
        prefix + "Patch": patch,
        prefix + "Query": query_schema(fields, pagination=True),
        prefix + "Count": query_schema(fields, pagination=False),
    }


def build_openapi(
    base: dict[str, object],
    catalogue: dict[str, object],
    cookie_name: str,
    *,
    actions: tuple[dict[str, object], ...] = (),
) -> dict[str, object]:
    result = deepcopy(base)
    paths = cast("dict[str, dict[str, object]]", result["paths"])
    templates = {
        path: paths.pop(path) for path in tuple(paths) if path.startswith(PREFIX)
    }
    components = cast("dict[str, object]", result.setdefault("components", {}))
    schemas = cast("dict[str, object]", components.setdefault("schemas", {}))
    for item in cast("list[dict[str, object]]", catalogue["objects"]):
        if item["persistence"] == "physical":
            schemas.update(_schemas(item))
            paths.update(
                _entity_paths(
                    item, templates, administrator=bool(catalogue["administrator"])
                )
            )
    result["x-mp-relations"] = _relations(catalogue)
    result["x-mp-actions"] = list(actions)
    result["x-mp-event-types"] = {
        str(item["key"]): list(EVENT_TYPES)
        for item in cast("list[dict[str, object]]", catalogue["objects"])
        if item["persistence"] == "physical"
    }
    if not catalogue["administrator"]:
        for path in tuple(paths):
            if path.startswith(("/api/admin/", "/api/operations/", "/api/iam/")):
                del paths[path]
    security = cast("dict[str, object]", components.setdefault("securitySchemes", {}))
    security.update(
        {
            "SessionCookie": {"type": "apiKey", "in": "cookie", "name": cookie_name},
            "CsrfToken": {"type": "apiKey", "in": "header", "name": "X-CSRF-Token"},
            "ApiKey": {"type": "http", "scheme": "bearer", "bearerFormat": "mp_crm"},
        }
    )
    _operation_security(paths)
    document_errors(paths, schemas)
    _replay_contract(paths)
    # Hash only this already-redacted document, never hidden source definitions.
    result["x-mp-policy-revision"] = catalogue["policyRevision"]
    result["x-mp-projection-revision"] = hashlib.sha256(
        json.dumps(
            result, sort_keys=True, separators=(",", ":"), ensure_ascii=False
        ).encode()
    ).hexdigest()
    return result


def _entity_paths(
    item: dict[str, object],
    templates: dict[str, dict[str, object]],
    *,
    administrator: bool,
) -> dict[str, dict[str, object]]:
    result: dict[str, dict[str, object]] = {}
    actions = cast("dict[str, bool]", item["actions"])
    for path, template in templates.items():
        suffix = path[len(PREFIX) :]
        if suffix in _PURGE_PATHS and not administrator:
            continue
        operations: dict[str, object] = {}
        for method, raw in template.items():
            if method in METHODS and actions.get(
                _ACTION.get((suffix, method), "read"), False
            ):
                operations[method] = _record_operation(item, suffix, method, raw)
        if operations:
            result["/api/records/" + str(item["key"]) + suffix] = operations
    return result


def _replay_contract(paths: dict[str, dict[str, object]]) -> None:
    for path, methods in paths.items():
        if not (
            path.startswith("/api/records/")
            or (path.startswith("/api/views/") and "/kanban/" in path)
        ):
            continue
        for method, raw in methods.items():
            if method not in METHODS:
                continue
            operation = cast("dict[str, object]", raw)
            parameters = cast(
                "list[dict[str, object]]", operation.get("parameters", [])
            )
            for parameter in parameters:
                if (
                    parameter.get("in") != "header"
                    or parameter.get("name") != "Idempotency-Key"
                ):
                    continue
                parameter["description"] = (
                    "New commands use v1.<Unix issued seconds>.<hex32 nonce>. "
                    "Keep the same key for retries. Results expire seven days "
                    "after issuance; "
                    "late keys return 409 IDEMPOTENCY_KEY_EXPIRED without execution. "
                    "Legacy opaque keys can only replay an existing, unexpired result."
                )
                operation["x-mp-idempotency"] = {
                    "keyFormat": "v1.<issuedSeconds>.<nonceHex32>",
                    "retentionSeconds": 604800,
                    "maxFutureClockSkewSeconds": 300,
                    "expiredStatus": 409,
                    "expiredCode": "IDEMPOTENCY_KEY_EXPIRED",
                    "legacy": "existing-unexpired-replay-only",
                    "policyRevisionFenced": True,
                }


def _record_operation(
    item: dict[str, object], suffix: str, method: str, raw: object
) -> dict[str, object]:
    key = str(item["key"])
    names = "MpEntity_" + key + "_"
    operation = deepcopy(cast("dict[str, object]", raw))
    operation["operationId"] = str(operation.get("operationId", method)) + "_" + key
    parameters = cast("list[dict[str, object]]", operation.get("parameters", []))
    operation["parameters"] = [
        parameter
        for parameter in parameters
        if not (parameter.get("in") == "path" and parameter.get("name") == "object_key")
    ]
    operation["tags"] = ["Records: " + key]
    operation["x-mp-schema-revision"] = item["schemaRevision"]
    operation["x-mp-model-revision"] = item["modelRevision"]
    if suffix == "/{record_id}/restore":
        cast("dict[str, object]", operation["responses"])["410"] = {
            "description": (
                "TRASH_RETENTION_EXPIRED: the 100-day retention period expired"
            ),
            "content": {
                "application/json": {
                    "schema": {"$ref": "#/components/schemas/MpApiError"}
                }
            },
        }
    if suffix in {"/query", "/trash/query"}:
        _request(operation, names + "Query")
        _response(
            operation,
            {
                "type": "object",
                "properties": {
                    "items": {
                        "type": "array",
                        "items": {
                            "$ref": "#/components/schemas/"
                            + names
                            + ("TrashRecord" if suffix == "/trash/query" else "Record")
                        },
                    },
                    "total": {"type": "integer", "minimum": 0},
                    "policyRevision": {"type": "integer"},
                },
                "required": ["items", "total", "policyRevision"],
            },
        )
    elif suffix == "/count":
        _request(operation, names + "Count")
    elif method != "delete" and suffix not in _PURGE_PATHS | {
        "/delete-many",
        "/{record_id}/delete",
    }:
        response_name = "TrashRecord" if suffix == "/trash/{record_id}" else "Record"
        _response(operation, {"$ref": "#/components/schemas/" + names + response_name})
        if suffix == "" and method == "post":
            _request(operation, names + "Create")
        elif method == "patch":
            _request(operation, names + "Patch")
    return operation


def _relations(catalogue: dict[str, object]) -> list[dict[str, object]]:
    objects = cast("list[dict[str, object]]", catalogue["objects"])
    readable = {str(item["key"]) for item in objects}
    result: list[dict[str, object]] = []
    for item in objects:
        if item["persistence"] != "physical":
            continue
        fields = {
            str(field["key"]): field
            for field in cast("list[dict[str, object]]", item["fields"])
        }
        for relation in cast("list[dict[str, object]]", item.get("relations", [])):
            field = fields[str(relation["field"])]
            targets = [
                key
                for key in cast("list[str]", relation["relatedObjects"])
                if key in readable
            ]
            if not targets:
                continue
            # Metadata already applies relate vs assign for ownership endpoints.
            writable = field.get("writable") is True
            result.append(
                {
                    "objectKey": item["key"],
                    "key": relation["key"],
                    "field": relation["field"],
                    "sourceKey": relation["sourceObject"],
                    "direction": relation["direction"],
                    "cardinality": relation["cardinality"],
                    "targetKeys": targets,
                    "modelRevision": item["modelRevision"],
                    "actions": {"link": writable, "unlink": writable},
                }
            )
    return result


def _operation_security(paths: dict[str, dict[str, object]]) -> None:
    public = {
        "/api/auth/login",
        "/api/auth/session",
        "/api/health/live",
        "/api/health/ready",
    }
    for path, methods in paths.items():
        for method, raw in methods.items():
            if method not in METHODS:
                continue
            operation = cast("dict[str, object]", raw)
            operation["security"] = (
                []
                if path in public
                else [
                    {"ApiKey": []},
                    {
                        "SessionCookie": [],
                        **(
                            {"CsrfToken": []}
                            if method in {"post", "put", "patch", "delete"}
                            else {}
                        ),
                    },
                ]
            )
