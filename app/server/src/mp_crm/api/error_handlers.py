"""Safe public errors: no SQL parameters, passwords, cookies or validation input."""

import logging
from traceback import walk_tb
from typing import overload
from uuid import uuid4

from argon2.exceptions import HashingError
from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
from psycopg import Error as PostgresError
from pydantic import BaseModel
from sqlalchemy.exc import DBAPIError, IntegrityError, SQLAlchemyError
from starlette.exceptions import HTTPException
from starlette.websockets import WebSocket

from mp_crm.api.error_registry import ERROR_REGISTRY, classified_error
from mp_crm.api.integrity_errors import integrity_details, integrity_message
from mp_crm.api.validation_messages import rule_message, validation_message
from mp_crm.calculations.errors import CalculationError
from mp_crm.core.access.errors import (
    AccessDeniedError,
    AccessError,
    AccessSchemaError,
    AccessValidationError,
    PolicyConflictError,
)
from mp_crm.core.auth.errors import (
    ApiAuthenticationRequiredError,
    AuthenticationFailedError,
    AuthenticationRequiredError,
    CsrfRejectedError,
    CsrfTokenRejectedError,
    LoginRateLimitedError,
)
from mp_crm.core.configuration.backup_archive import BackupDependencyError
from mp_crm.core.configuration.errors import (
    ConfigurationConflictError,
    ConfigurationError,
    ConfigurationInvalidError,
    ConfigurationUnavailableError,
)
from mp_crm.core.execution.errors import (
    ExecutionConflictError,
    ExecutionError,
    ExecutionHistoryExpiredError,
    ExecutionNotFoundError,
    ExecutionValidationError,
    JournalLimitError,
    RuntimeNotReadyError,
)
from mp_crm.core.identity.errors import (
    IdentityAccessDeniedError,
    IdentityConflictError,
    IdentityNotFoundError,
    IdentitySchemaError,
    IdentityValidationError,
    InvalidAccountEmailError,
)
from mp_crm.core.workflows.validation_errors import WorkflowValidationError
from mp_crm.files.i_storage import StorageError
from mp_crm.options.errors import OptionUnavailableError
from mp_crm.pipelines.errors import PipelineRequirementsError
from mp_crm.records.errors import (
    BoardBookingConflictError,
    BoardCapacityError,
    BoardPerformerCapacityError,
    CalendarPlanError,
    ColumnCapacityError,
    ColumnPerformerCapacityError,
    DefinitionError,
    FieldValidationDefinitionError,
    FutureReservationsError,
    IdempotencyKeyExpiredError,
    IncompleteSubtasksError,
    IndexStorageConflictError,
    LocalizedDefinitionError,
    LocalizedValidationError,
    ModelVersionConflictError,
    ObjectNotFoundError,
    PerformerCapacityError,
    RecordError,
    RecordFieldsValidationError,
    RecordNotFoundError,
    RelatedDraftValidationError,
    RelationCardinalityConflictError,
    RequiredFieldError,
    TaskHierarchyCycleError,
    TaskParentCompletedError,
    TrashRetentionExpiredError,
    UniqueSetDefinitionError,
    UniqueSetDuplicateError,
    UniqueSetProtectedError,
    ValidationRuleError,
    VersionConflictError,
)

logger = logging.getLogger(__name__)


def error_response(  # noqa: PLR0913 - explicit HTTP status, headers and safe details
    request: Request,
    status: int,
    code: str,
    message: str,
    headers: dict[str, str] | None = None,
    *,
    details: dict[str, object] | None = None,
) -> JSONResponse:
    correlation = getattr(request.state, "correlation_id", None) or str(uuid4())
    return JSONResponse(
        status_code=status,
        content={
            "error": classified_error(code, message, correlation, details=details)
        },
        headers={
            "Cache-Control": "no-store",
            "X-Request-ID": correlation,
            **(headers or {}),
        },
    )


# Ordered: narrow exceptions must precede their base classes. A None message
# means the application's documented safe message, never arbitrary DB/input text.
_ERROR_POLICIES: tuple[
    tuple[type[Exception] | tuple[type[Exception], ...], int, str, str | None], ...
] = (
    (RuntimeNotReadyError, 503, "SERVICE_UNAVAILABLE", None),
    (StorageError, 503, "STORAGE_UNAVAILABLE", "File storage is unavailable"),
    (BackupDependencyError, 422, "BACKUP_DEPENDENCY_INVALID", None),
    (ConfigurationInvalidError, 422, "CONFIGURATION_INVALID", None),
    (ConfigurationConflictError, 409, "CONFIGURATION_CONFLICT", None),
    (ConfigurationUnavailableError, 503, "CONFIGURATION_UNAVAILABLE", None),
    (IndexStorageConflictError, 409, "INDEX_STORAGE_CONFLICT", None),
    (UniqueSetDuplicateError, 422, "UNIQUE_SET_DUPLICATE", None),
    (UniqueSetProtectedError, 422, "UNIQUE_SET_PROTECTED", None),
    (UniqueSetDefinitionError, 422, "UNIQUE_SET_INVALID", None),
    (FieldValidationDefinitionError, 422, "VALIDATION_FAILED", None),
    (DefinitionError, 422, "CONFIGURATION_INVALID", None),
    (ExecutionConflictError, 409, "EXECUTION_CONFLICT", None),
    (ExecutionNotFoundError, 404, "NOT_FOUND", None),
    (ExecutionHistoryExpiredError, 410, "EXECUTION_HISTORY_EXPIRED", None),
    ((ExecutionValidationError, JournalLimitError), 422, "VALIDATION_FAILED", None),
    (ExecutionError, 503, "SERVICE_UNAVAILABLE", "Execution storage is unavailable"),
    (AccessDeniedError, 403, "AUTHORIZATION_DENIED", None),
    (PolicyConflictError, 409, "POLICY_VERSION_CONFLICT", None),
    (AccessValidationError, 422, "VALIDATION_FAILED", None),
    (
        CalendarPlanError,
        422,
        "TASK_RESOURCE_CALENDAR_REQUIRED",
        "Change planned time in the resource calendar",
    ),
    (TaskParentCompletedError, 422, "TASK_PARENT_COMPLETED", None),
    (TaskHierarchyCycleError, 422, "TASK_HIERARCHY_CYCLE", None),
    (IncompleteSubtasksError, 422, "TASK_SUBTASKS_INCOMPLETE", None),
    (IntegrityError, 409, "CONFLICT", None),
    (
        AccessSchemaError,
        503,
        "SERVICE_UNAVAILABLE",
        "Access configuration is unavailable",
    ),
    (AuthenticationFailedError, 401, "AUTHENTICATION_FAILED", None),
    (AuthenticationRequiredError, 401, "AUTHENTICATION_REQUIRED", None),
    (CsrfTokenRejectedError, 403, "CSRF_TOKEN_REJECTED", None),
    ((CsrfRejectedError, IdentityAccessDeniedError), 403, "AUTHORIZATION_DENIED", None),
    (
        (IdentityNotFoundError, RecordNotFoundError, ObjectNotFoundError),
        404,
        "NOT_FOUND",
        "Requested record was not found",
    ),
    (BoardCapacityError, 409, "BOARD_WIP_LIMIT", None),
    (BoardPerformerCapacityError, 409, "BOARD_PERFORMER_WIP_LIMIT", None),
    (ColumnPerformerCapacityError, 409, "COLUMN_PERFORMER_WIP_LIMIT", None),
    (ColumnCapacityError, 409, "COLUMN_WIP_LIMIT", None),
    (PerformerCapacityError, 409, "PERFORMER_WIP_LIMIT", None),
    (FutureReservationsError, 409, "FUTURE_RESERVATIONS", None),
    (ModelVersionConflictError, 409, "MODEL_VERSION_CONFLICT", None),
    (IdempotencyKeyExpiredError, 409, "IDEMPOTENCY_KEY_EXPIRED", None),
    (TrashRetentionExpiredError, 410, "TRASH_RETENTION_EXPIRED", None),
    ((IdentityConflictError, VersionConflictError), 409, "CONFLICT", None),
)


def upload_guard_error(request: Request, error: Exception) -> JSONResponse:
    """Reject pre-routing failures using only fixed public messages."""
    if isinstance(error, ApiAuthenticationRequiredError):
        return error_response(
            request,
            401,
            "AUTHENTICATION_REQUIRED",
            "An active API key is required",
            {"WWW-Authenticate": "Bearer"},
        )
    if isinstance(error, LoginRateLimitedError):
        return error_response(
            request,
            429,
            "RATE_LIMITED",
            "Too many login attempts; try again later",
            {"Retry-After": str(error.retry_after)},
        )
    for error_types, status_code, code, message in _ERROR_POLICIES:
        if isinstance(error, error_types):
            return error_response(
                request,
                status_code,
                code,
                message or ERROR_REGISTRY[code].description,
            )
    if isinstance(error, HTTPException):
        return error_response(
            request,
            error.status_code,
            "REQUEST_REJECTED",
            "Request could not be processed",
        )
    if isinstance(
        error, (IdentityValidationError, RecordError, RequestValidationError)
    ):
        return error_response(
            request, 422, "VALIDATION_FAILED", "Request fields are invalid"
        )
    logger.error("Backup upload guard failed: %s", type(error).__name__)
    status, code, public_message = (
        (503, "SERVICE_UNAVAILABLE", "Required service is temporarily unavailable")
        if isinstance(error, (SQLAlchemyError, HashingError, IdentitySchemaError))
        else (500, "INTERNAL_ERROR", "Request could not be completed")
    )
    return error_response(request, status, code, public_message)


@overload
async def expected_error(request: Request, error: Exception) -> JSONResponse: ...


@overload
async def expected_error(request: WebSocket, error: Exception) -> None: ...


async def expected_error(
    request: Request | WebSocket, error: Exception
) -> JSONResponse | None:
    # Starlette passes a WebSocket to registered exception handlers as well.
    # An accepted connection must never attempt an HTTP error response.
    if isinstance(request, WebSocket):
        code = 1008 if isinstance(error, AuthenticationRequiredError) else 1013
        logger.error("Live transport failed: %s", type(error).__name__)
        await request.close(code=code)
        return None
    if isinstance(error, LoginRateLimitedError):
        return error_response(
            request,
            429,
            "RATE_LIMITED",
            str(error),
            {"Retry-After": str(error.retry_after)},
        )
    if isinstance(error, ApiAuthenticationRequiredError):
        return error_response(
            request,
            401,
            "AUTHENTICATION_REQUIRED",
            str(error),
            {"WWW-Authenticate": "Bearer"},
        )
    if isinstance(
        error,
        (BoardBookingConflictError, OptionUnavailableError, PipelineRequirementsError),
    ):
        code = (
            "BOARD_BOOKING_CONFLICT"
            if isinstance(error, BoardBookingConflictError)
            else "OPTION_UNAVAILABLE"
            if isinstance(error, OptionUnavailableError)
            else "PIPELINE_REQUIREMENTS"
        )
        details = dict(error.details)
        if isinstance(error, OptionUnavailableError):
            field = details["field"]
            if isinstance(field, str):
                details["validationMessage"] = validation_message(
                    "apiValidationOptionUnavailable", field
                )
        return error_response(
            request,
            409 if isinstance(error, BoardBookingConflictError) else 422,
            code,
            str(error),
            details=details,
        )
    for error_types, status_code, code, message in _ERROR_POLICIES:
        if isinstance(error, error_types):
            safe_message = (
                integrity_message(error)
                if isinstance(error, IntegrityError)
                else str(error)
                if message is None
                else message
            )
            details: dict[str, object] | None = (
                {"issues": error.issues[:_MAX_VALIDATION_REASONS]}
                if isinstance(error, BackupDependencyError)
                else {
                    "fields": list(error.fields),
                    "validationMessage": error.message_details(),
                }
                if isinstance(error, LocalizedDefinitionError)
                else integrity_details(request, error)
                if isinstance(error, (IntegrityError, RelationCardinalityConflictError))
                else None
            )
            return error_response(
                request, status_code, code, safe_message, details=details
            )
    return _infrastructure_error(request, error)


def _infrastructure_error(request: Request, error: Exception) -> JSONResponse:
    if isinstance(error, (SQLAlchemyError, HashingError, IdentitySchemaError)):
        original = error.orig if isinstance(error, DBAPIError) else None
        sqlstate = original.sqlstate if isinstance(original, PostgresError) else None
        stack = "\n".join(
            f"  {frame.f_code.co_filename}:{line} in {frame.f_code.co_name}"
            for frame, line in walk_tb(error.__traceback__)
        )
        logger.error(
            "Authentication infrastructure failed: %s (SQLSTATE %s)\n%s",
            type(error).__name__,
            sqlstate or "n/a",
            stack or "No traceback available",
        )
        return error_response(
            request,
            503,
            "SERVICE_UNAVAILABLE",
            "Required service is temporarily unavailable",
        )
    if isinstance(error, HTTPException):
        return error_response(
            request,
            error.status_code,
            "REQUEST_REJECTED",
            "Request could not be processed",
        )
    if isinstance(error, RequestValidationError):
        return _request_validation_error(request, error)
    if isinstance(
        error,
        (
            RecordFieldsValidationError,
            LocalizedValidationError,
            RequiredFieldError,
            ValidationRuleError,
        ),
    ):
        return error_response(
            request,
            422,
            "VALIDATION_FAILED",
            str(error),
            details=_record_validation_details(error),
        )
    if isinstance(error, (IdentityValidationError, RecordError)):
        return error_response(
            request,
            422,
            "VALIDATION_FAILED",
            str(error),
            details=_validation_details(error),
        )
    logger.error("Unhandled API error: %s", type(error).__name__)
    return error_response(
        request, 500, "INTERNAL_ERROR", "Request could not be completed"
    )


def _record_validation_details(
    error: RecordFieldsValidationError
    | LocalizedValidationError
    | RequiredFieldError
    | ValidationRuleError,
) -> dict[str, object]:
    if isinstance(error, RecordFieldsValidationError):
        return {
            "validationMessages": [_field_error_message(item) for item in error.errors],
            **(
                {"relatedDraft": error.draft}
                if isinstance(error, RelatedDraftValidationError)
                else {}
            ),
        }
    message = _field_error_message(error)
    if isinstance(error, LocalizedValidationError):
        return {"validationMessage": message}
    if isinstance(error, ValidationRuleError):
        return {"validationMessages": [message], "validationReasons": [str(error)]}
    return {"validationMessages": [message]}


def _field_error_message(
    error: LocalizedValidationError | RequiredFieldError | ValidationRuleError,
) -> dict[str, object]:
    if isinstance(error, LocalizedValidationError):
        return error.message_details()
    if isinstance(error, RequiredFieldError):
        return validation_message("apiValidationRequired", error.field)
    return rule_message(error.rule, error.field)


def _validation_details(
    error: IdentityValidationError | RecordError,
) -> dict[str, object] | None:
    if isinstance(error, InvalidAccountEmailError):
        return {
            "validationMessages": [
                validation_message("apiValidationAccountEmail", "email")
            ]
        }
    if isinstance(error, CalculationError) and error.configuration_field is not None:
        object_key, field_key, section = error.configuration_field
        return {
            "configurationObjectKey": object_key,
            "configurationFieldKey": field_key,
            "configurationFieldSection": section,
        }
    if isinstance(error, WorkflowValidationError) and error.messages:
        return {
            "validationMessages": [
                message.message_details()
                for message in error.messages[:_MAX_VALIDATION_REASONS]
            ]
        }
    return None


def _request_validation_error(
    request: Request, error: RequestValidationError
) -> JSONResponse:
    # Never expose Pydantic's raw paths, messages, input or context.
    reasons: list[str] = []
    messages: list[dict[str, object]] = []
    fields = _request_field_names(request)
    for item in error.errors():
        # Dictionary keys and custom validator messages may contain input. Only
        # the first declared field and a fixed reason may be copied or persisted.
        loc = list(item["loc"])
        if loc and loc[0] in {"body", "query", "path", "header", "cookie"}:
            loc = loc[1:]
        field = next((name for name in fields if loc and name == loc[0]), "")
        reason, key = _TRANSPORT_REASONS.get(
            str(item["type"]), ("Invalid request value", "apiValidationGeneral")
        )
        reasons.append(f"{field}: {reason}" if field else reason)
        localized = validation_message(key, field or None)
        if len(messages) < _MAX_VALIDATION_REASONS and localized not in messages:
            messages.append(localized)
    public_reasons = list(dict.fromkeys(reasons))[:_MAX_VALIDATION_REASONS]
    return error_response(
        request,
        422,
        "VALIDATION_FAILED",
        "; ".join(public_reasons) or "Request fields are invalid",
        details={
            "validationReasons": public_reasons,
            "validationMessages": messages,
        },
    )


_MAX_VALIDATION_REASONS = 15
_TRANSPORT_REASONS = {
    "missing": ("Field required", "apiValidationRequired"),
    "int_parsing": ("Expected an integer", "apiValidationInteger"),
    "int_type": ("Expected an integer", "apiValidationInteger"),
    "bool_parsing": ("Expected a boolean", "apiValidationBoolean"),
    "bool_type": ("Expected a boolean", "apiValidationBoolean"),
    "string_type": ("Expected text", "apiValidationText"),
    "list_type": ("Expected a list", "apiValidationList"),
    "dict_type": ("Expected an object", "apiValidationObject"),
    "uuid_parsing": ("Expected a UUID", "apiValidationUuid"),
    "extra_forbidden": ("Unexpected field", "apiValidationUnexpectedField"),
}


def _request_field_names(request: Request) -> set[str]:
    route = request.scope.get("route")
    if not isinstance(route, APIRoute):
        return set()
    fields = {
        item.alias
        for item in (*route.dependant.path_params, *route.dependant.query_params)
    }
    for param in route.dependant.body_params:
        fields.add(param.alias)
        model = param.field_info.annotation
        if isinstance(model, type) and issubclass(model, BaseModel):
            fields.update(item.alias or key for key, item in model.model_fields.items())
    return fields


def install_error_handlers(app: FastAPI) -> None:
    for error_type in (
        ConfigurationError,
        ExecutionError,
        AccessError,
        AuthenticationRequiredError,
        AuthenticationFailedError,
        CsrfRejectedError,
        LoginRateLimitedError,
        IdentityAccessDeniedError,
        IdentityConflictError,
        IdentityNotFoundError,
        IdentityValidationError,
        IdentitySchemaError,
        RecordError,
        StorageError,
        RequestValidationError,
        SQLAlchemyError,
        HashingError,
        HTTPException,
        Exception,
    ):
        app.add_exception_handler(error_type, expected_error)
