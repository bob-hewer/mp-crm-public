"""Stable diagnostic codes and safe notification copy for public errors."""

from dataclasses import dataclass
from typing import Literal


@dataclass(frozen=True, slots=True)
class PublicError:
    human_code: str
    title: str
    description: str
    severity: Literal["warning", "error"] = "warning"
    describe_with_reason: bool = False


ERROR_REGISTRY: dict[str, PublicError] = {
    "AUTHENTICATION_REQUIRED": PublicError(
        "E101", "Sign in required", "Sign in to continue.", "error"
    ),
    "AUTHENTICATION_FAILED": PublicError(
        "W101", "Sign in failed", "Check your email and password and try again."
    ),
    "AUTHORIZATION_DENIED": PublicError(
        "W102", "Access denied", "You do not have permission to complete this request."
    ),
    "CSRF_TOKEN_REJECTED": PublicError(
        "W104", "Session token expired", "Refresh the session and retry the request."
    ),
    "RATE_LIMITED": PublicError(
        "W103", "Too many attempts", "Wait before trying again."
    ),
    "VALIDATION_FAILED": PublicError(
        "W201", "Invalid input", "Check the entered values and try again."
    ),
    "CONFIGURATION_INVALID": PublicError(
        "W202", "Invalid configuration", "Check the configuration before saving."
    ),
    "BACKUP_DEPENDENCY_INVALID": PublicError(
        "W210",
        "Archive dependency unresolved",
        "Review the affected archive references and the selected sections.",
    ),
    "UNIQUE_SET_DUPLICATE": PublicError(
        "E211",
        "Validation error",
        "Existing records share this combination of values.",
        "error",
        describe_with_reason=True,
    ),
    "UNIQUE_SET_PROTECTED": PublicError(
        "E212",
        "Validation error",
        "Protected storage prevents enforcing this constraint.",
        "error",
        describe_with_reason=True,
    ),
    "UNIQUE_SET_INVALID": PublicError(
        "E213",
        "Validation error",
        "The declaration of the field set is invalid.",
        "error",
        describe_with_reason=True,
    ),
    "INDEX_STORAGE_CONFLICT": PublicError(
        "E214",
        "Index storage conflict",
        "Installed index storage differs from its published definition.",
        "error",
        describe_with_reason=True,
    ),
    "OPTION_UNAVAILABLE": PublicError(
        "W203", "Option unavailable", "Refresh the available options and select again."
    ),
    "PIPELINE_REQUIREMENTS": PublicError(
        "W204", "Required values missing", "Complete the required transition fields."
    ),
    "TASK_RESOURCE_CALENDAR_REQUIRED": PublicError(
        "W209",
        "Resource calendar required",
        "Open the resource calendar from the task to change its planned time.",
    ),
    "TASK_PARENT_COMPLETED": PublicError(
        "W207",
        "Parent task is closed",
        "Reopen the parent before adding an open subtask.",
    ),
    "TASK_HIERARCHY_CYCLE": PublicError(
        "W208",
        "Cannot nest this task",
        "Choose a parent outside this task's own branch.",
    ),
    "TASK_SUBTASKS_INCOMPLETE": PublicError(
        "W206",
        "Subtasks are still open",
        "Complete the subtasks before completing this task.",
    ),
    "CONFLICT": PublicError(
        "W301", "Changes conflict", "Refresh the current state before trying again."
    ),
    "BOARD_BOOKING_CONFLICT": PublicError(
        "W313",
        "Конфликт бронирования",
        "Выберите свободное время или снимите планирование задачи.",
    ),
    "BOARD_WIP_LIMIT": PublicError(
        "W310", "Доска заполнена", "Освободите место в одной из учитываемых колонок."
    ),
    "BOARD_PERFORMER_WIP_LIMIT": PublicError(
        "W311",
        "Достигнут лимит исполнителя на доске",
        "Выберите другого исполнителя или освободите место в учитываемой колонке.",
    ),
    "COLUMN_PERFORMER_WIP_LIMIT": PublicError(
        "W312",
        "Достигнут лимит исполнителя в колонке",
        "Выберите другого исполнителя или освободите место в этой колонке.",
    ),
    "COLUMN_WIP_LIMIT": PublicError(
        "W308",
        "Колонка заполнена",
        "Достигнут лимит записей. Освободите место в колонке.",
    ),
    "PERFORMER_WIP_LIMIT": PublicError(
        "W309",
        "Исполнитель достиг лимита WiP",
        "Выберите другого исполнителя или освободите место среди задач и записей CRM.",
    ),
    "FUTURE_RESERVATIONS": PublicError(
        "W307",
        "Future reservations",
        "Confirm release of future time before completing this task.",
    ),
    "MODEL_VERSION_CONFLICT": PublicError(
        "W302", "Model changed", "Refresh metadata before saving your changes."
    ),
    "POLICY_VERSION_CONFLICT": PublicError(
        "W303", "Permissions changed", "Refresh permissions before trying again."
    ),
    "CONFIGURATION_CONFLICT": PublicError(
        "W304", "Configuration changed", "Refresh the configuration before saving."
    ),
    "EXECUTION_CONFLICT": PublicError(
        "W305", "Execution changed", "Refresh the execution state before trying again."
    ),
    "IDEMPOTENCY_KEY_EXPIRED": PublicError(
        "W306",
        "Retry window expired",
        "Check the previous command outcome before submitting a new command.",
    ),
    "NOT_FOUND": PublicError(
        "W401", "Not found", "The requested resource is unavailable."
    ),
    "REQUEST_REJECTED": PublicError(
        "W402", "Request rejected", "Check the request and try again."
    ),
    "REQUEST_TOO_LARGE": PublicError(
        "W403", "Request too large", "Reduce the request size and try again."
    ),
    "PAYLOAD_TOO_LARGE": PublicError(
        "W404", "Publication too large", "Reduce the publication size and try again."
    ),
    "TRASH_RETENTION_EXPIRED": PublicError(
        "W405",
        "Retention expired",
        "The record cannot be restored after its 100-day retention period.",
    ),
    "EXECUTION_HISTORY_EXPIRED": PublicError(
        "W406",
        "Execution history expired",
        "Detailed execution history is retained for 90 days. "
        "Previous effects cannot be replayed with the same key.",
    ),
    "INVALID_EDIT_TOKENS": PublicError(
        "W205", "Editing session invalid", "Reopen the record before editing."
    ),
    "SERVICE_UNAVAILABLE": PublicError(
        "E501",
        "Service unavailable",
        "Try again when the service is available.",
        "error",
    ),
    "STORAGE_UNAVAILABLE": PublicError(
        "E502",
        "File storage unavailable",
        "Try again when file storage is available.",
        "error",
    ),
    "CONFIGURATION_UNAVAILABLE": PublicError(
        "E503",
        "Configuration unavailable",
        "Try again when configuration storage is available.",
        "error",
    ),
    "INTERNAL_ERROR": PublicError(
        "E999",
        "Request failed",
        "Try again or share the diagnostic code with your administrator.",
        "error",
    ),
}


def classified_error(
    code: str,
    message: str,
    correlation: str,
    *,
    details: dict[str, object] | None = None,
) -> dict[str, object]:
    classification = ERROR_REGISTRY.get(code, ERROR_REGISTRY["INTERNAL_ERROR"])
    field_refusal = bool(
        details and ("validationMessage" in details or "validationMessages" in details)
    )
    return {
        "code": code,
        "message": message,
        "correlationId": correlation,
        "humanCode": classification.human_code,
        "title": "Validation error" if field_refusal else classification.title,
        "description": message
        if field_refusal or classification.describe_with_reason
        else classification.description,
        "severity": "error" if field_refusal else classification.severity,
        **({"details": details} if details is not None else {}),
    }
