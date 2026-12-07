"""Safe, transport-independent failures for account operations."""


class IdentityError(RuntimeError):
    """Base class for expected failures; messages must not contain secrets."""


class IdentityValidationError(IdentityError):
    """An account command contains an invalid value."""


class InvalidAccountEmailError(IdentityValidationError):
    """The address cannot be assigned to a new human account."""


class IdentityConflictError(IdentityError):
    """An account command conflicts with a version or identity invariant."""


class IdentityNotFoundError(IdentityError):
    """The requested account does not exist."""

    def __init__(self) -> None:
        super().__init__("User was not found")


class IdentityAccessDeniedError(IdentityError):
    """Only a current, unblocked system administrator can use this operation."""

    def __init__(self) -> None:
        super().__init__("An active system administrator is required")


class IdentitySchemaError(IdentityError):
    """The explicitly installed identity schema is absent or incompatible."""
