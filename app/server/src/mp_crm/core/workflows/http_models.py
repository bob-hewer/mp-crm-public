"""An HTTP step is a durable external effect, never evaluated as user code."""

from typing import Literal, Protocol

from pydantic import Field, JsonValue

from mp_crm.core.execution.errors import ExecutionValidationError
from mp_crm.core.execution.models import HandlerKey
from mp_crm.core.workflows.definition import WorkflowModel

HTTP_WORKFLOW_HANDLER = HandlerKey("workflow.http", 1)
MAX_HTTP_BYTES = 100_000


class HttpStep(WorkflowModel):
    url: str = Field(min_length=1, max_length=2048)
    method: Literal["GET", "POST", "PUT", "PATCH", "DELETE"] = "GET"
    headers: dict[str, str] = Field(default_factory=dict, max_length=20)
    body: JsonValue = None
    timeout_seconds: int = Field(default=10, ge=1, le=10, alias="timeoutSeconds")


def _entries(value: JsonValue, *, headers: bool) -> dict[str, JsonValue]:
    maximum = 20 if headers else 100
    if not isinstance(value, list) or len(value) > maximum:
        message = f"HTTP field rows must be an array with at most {maximum} entries"
        raise ExecutionValidationError(message)
    result: dict[str, JsonValue] = {}
    names: set[str] = set()
    for index, item in enumerate(value):
        if not isinstance(item, dict) or set(item) != {"key", "value"}:
            message = f"HTTP field row {index + 1} requires key and value"
            raise ExecutionValidationError(message)
        key = item["key"]
        if not isinstance(key, str) or not key.strip():
            message = f"HTTP field row {index + 1} requires a non-empty text key"
            raise ExecutionValidationError(message)
        identity = key.lower() if headers else key
        if identity in names:
            message = f"HTTP field row {index + 1} repeats a resolved key"
            raise ExecutionValidationError(message)
        names.add(identity)
        if headers and not isinstance(item["value"], str):
            message = f"HTTP header row {index + 1} requires a text value"
            raise ExecutionValidationError(message)
        result[key] = item["value"]
    return result


def build_http_step(config: dict[str, JsonValue]) -> HttpStep:
    """Fold authoring rows only after ordinary workflow value resolution."""
    values = dict(config)
    for source, target in (("headerEntries", "headers"), ("bodyEntries", "body")):
        if source not in values:
            continue
        if target in values:
            message = f"HTTP {target} and {source} cannot be configured together"
            raise ExecutionValidationError(message)
        values[target] = _entries(values.pop(source), headers=target == "headers")
    return HttpStep.model_validate(values)


class IWorkflowHttpTransport(Protocol):
    async def send(self, step: HttpStep, key: str) -> dict[str, JsonValue]: ...
