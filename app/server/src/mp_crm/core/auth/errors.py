"""Safe authentication failures shared by all transport adapters."""


class AuthenticationError(RuntimeError):
    """An expected authentication failure, never an infrastructure fallback."""


class AuthenticationRequiredError(AuthenticationError):
    def __init__(self) -> None:
        super().__init__("An active session is required")


class AuthenticationFailedError(AuthenticationError):
    def __init__(self) -> None:
        super().__init__("Email or password is incorrect")


class ApiAuthenticationRequiredError(AuthenticationRequiredError):
    def __init__(self) -> None:
        AuthenticationError.__init__(self, "An active API key is required")


class CsrfRejectedError(AuthenticationError):
    def __init__(self) -> None:
        super().__init__("Request origin or CSRF token is invalid")


class CsrfTokenRejectedError(CsrfRejectedError):
    """The token was rejected before the application operation was invoked."""


class LoginRateLimitedError(AuthenticationError):
    def __init__(self, retry_after: int) -> None:
        self.retry_after = max(1, retry_after)
        super().__init__("Too many login attempts; try again later")
