"""Stable operator errors never contain a job payload or infrastructure details."""


class ExecutionError(RuntimeError):
    pass


class RuntimeNotReadyError(ExecutionError):
    def __init__(self) -> None:
        super().__init__(
            "Execution runtime is not ready; restart preparation is required"
        )


class ExecutionValidationError(ExecutionError):
    def __init__(
        self, message: str = "Invalid execution request or persisted execution context"
    ) -> None:
        super().__init__(message)


class ExecutionConflictError(ExecutionError):
    def __init__(self) -> None:
        super().__init__(
            "Execution state or idempotency key conflicts with this request"
        )


class ExecutionNotFoundError(ExecutionError):
    def __init__(self) -> None:
        super().__init__("Execution entry was not found")


class ExecutionHistoryExpiredError(ExecutionError):
    def __init__(self) -> None:
        super().__init__("Detailed execution history has expired after 90 days")


class ExecutionSchemaError(ExecutionError):
    def __init__(self) -> None:
        super().__init__(
            "Execution schema is absent, partial, or incompatible; expl"
            "icit installation required"
        )


class LostLeaseError(ExecutionError):
    def __init__(self) -> None:
        super().__init__("Job lease is no longer owned by this attempt")


class RetryableJobError(ExecutionError):
    """Trusted internal handlers may explicitly request a bounded retry."""

    def __init__(self) -> None:
        super().__init__("Retryable internal job failure")


class JournalLimitError(ExecutionError):
    def __init__(self) -> None:
        super().__init__("Mutation exceeds the bounded transactional audit budget")
