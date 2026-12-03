"""Safe contextual diagnostics, without exception input values or tracebacks."""

from pydantic import ValidationError

from mp_crm.core.workflows.definition import Node
from mp_crm.records.errors import LocalizedValidationError, ValueValidationError


def settings_errors(error: ValidationError) -> tuple[str, ...]:
    return tuple(
        f"{'.'.join(str(part) for part in item['loc'])}: {item['msg']}"
        for item in error.errors(include_input=False, include_context=False)
    )


def node_error(node: Node, message: str) -> str:
    key = node.config.get("objectKey")
    owner = f" ({key})" if isinstance(key, str) else ""
    return f'Step "{node.label}" [{node.id}]{owner}: {message}'


class WorkflowValidationError(ValueValidationError):
    def __init__(
        self,
        errors: tuple[str, ...],
        messages: tuple[LocalizedValidationError, ...] = (),
    ) -> None:
        super().__init__("Workflow validation failed:\n" + "\n".join(errors))
        self.messages = messages


class WorkflowStepError(ValueValidationError):
    def __init__(self, node: Node, error: Exception, message: str) -> None:
        super().__init__(node_error(node, message))
        self.original = error
