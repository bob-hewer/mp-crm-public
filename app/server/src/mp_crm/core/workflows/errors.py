from typing import NoReturn


class WorkflowConfigurationError(ValueError):
    """An authored graph/value error with a safe, input-free explanation."""


def invalid(message: str) -> NoReturn:
    raise WorkflowConfigurationError(message)
