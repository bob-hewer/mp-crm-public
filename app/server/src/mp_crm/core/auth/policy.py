"""Fixed bounded session/throttle policy; values are supplied by the bootstrap."""

from dataclasses import dataclass
from datetime import timedelta


@dataclass(frozen=True, slots=True)
class AuthenticationPolicy:
    idle_timeout: timedelta = timedelta(minutes=60)
    absolute_timeout: timedelta = timedelta(hours=24)
    remembered_timeout: timedelta = timedelta(days=30)
    touch_interval: timedelta = timedelta(seconds=30)
    attempt_window: timedelta = timedelta(minutes=15)
    block_duration: timedelta = timedelta(minutes=15)
    account_attempts: int = 5
    address_attempts: int = 20
    csrf_token_limit: int = 32

    def __post_init__(self) -> None:
        if not timedelta(0) < self.touch_interval < self.idle_timeout:
            message = "Session touch interval must be positive and below idle timeout"
            raise ValueError(message)
        if self.absolute_timeout < self.idle_timeout:
            message = "Absolute session timeout must not be shorter than idle timeout"
            raise ValueError(message)
        if self.account_attempts < 1 or self.address_attempts < 1:
            message = "Login attempt limits must be positive"
            raise ValueError(message)
