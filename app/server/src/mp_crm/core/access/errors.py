"""Transport-independent access failures without database or secret details."""


class AccessError(RuntimeError):
    """Base for expected access-operation failures."""


class AccessDeniedError(AccessError):
    def __init__(self) -> None:
        super().__init__("The requested operation is not permitted")


class AccessValidationError(AccessError):
    """Invalid or currently unsupported permission/binding contract."""


class PolicyConflictError(AccessError):
    def __init__(self) -> None:
        super().__init__("Access configuration changed; read it again before saving")


class AccessSchemaError(AccessError):
    """Explicit schema installation is required or incompatible."""
