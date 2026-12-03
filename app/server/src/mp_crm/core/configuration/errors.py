"""Safe errors with no source contents, secrets, or filesystem paths."""


class ConfigurationError(RuntimeError):
    """Base configuration operation failure."""


class ConfigurationInvalidError(ConfigurationError):
    def __init__(self, message: str = "Invalid configuration bundle") -> None:
        super().__init__(message)


class SchemaRebuildRequiredError(ConfigurationInvalidError):
    """Valid authored files require a physical migration before activation."""


class ConfigurationConflictError(ConfigurationError):
    def __init__(self) -> None:
        super().__init__("Configuration changed; export and prepare a new plan")


class ConfigurationUnavailableError(ConfigurationError):
    def __init__(self) -> None:
        super().__init__(
            "Configuration source storage is not configured or unavailable"
        )
