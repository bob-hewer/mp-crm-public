"""Validated runtime settings for the Python server."""

import re
from enum import StrEnum
from ipaddress import IPv4Address, IPv6Address, ip_network
from pathlib import Path
from typing import cast
from urllib.parse import SplitResult, quote, urlsplit
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import (
    Field,
    PostgresDsn,
    SecretStr,
    TypeAdapter,
    ValidationError,
    ValidationInfo,
    field_validator,
    model_validator,
)
from pydantic_settings import (
    BaseSettings,
    DotEnvSettingsSource,
    EnvSettingsSource,
    SettingsConfigDict,
)
from sqlalchemy.engine import URL

from mp_crm.core.auth.origin import normalized_origin

MAX_DNS_HOSTNAME_LENGTH = 253


def split_cache_redis_url(raw: str) -> SplitResult:
    """Apply the application's Redis TCP URL policy before transport parsing."""
    message = "Cache URL must be a Redis TCP DSN without query options"
    try:
        url = urlsplit(raw)
        allowed = (
            raw == raw.strip()
            and url.scheme in {"redis", "rediss"}
            and bool(url.hostname)
            and url.port != 0
            and not url.query
            and not url.fragment
            and (url.path in {"", "/"} or url.path[1:].isdigit())
        )
    except ValueError:
        raise ValueError(message) from None
    if not allowed:
        raise ValueError(message)
    return url


class Environment(StrEnum):
    """Supported runtime environments."""

    DEVELOPMENT = "development"
    TEST = "test"
    PRODUCTION = "production"


class LogLevel(StrEnum):
    """Supported server log levels."""

    DEBUG = "DEBUG"
    INFO = "INFO"
    WARNING = "WARNING"
    ERROR = "ERROR"
    CRITICAL = "CRITICAL"


class Settings(BaseSettings):
    """Validated process configuration."""

    model_config = SettingsConfigDict(
        env_prefix="MP_CRM_",
        env_file=None,
        extra="ignore",
        case_sensitive=False,
        hide_input_in_errors=True,
    )

    env: Environment = Environment.DEVELOPMENT
    bind_host: IPv4Address | IPv6Address = IPv4Address("127.0.0.1")
    port: int = Field(default=3201, ge=1, le=65535)
    log_level: LogLevel = LogLevel.INFO
    request_profiling_enabled: bool = False
    trusted_proxies: tuple[str, ...] = ()
    time_zone: str = "UTC"

    @field_validator("time_zone")
    @classmethod
    def validate_time_zone(cls, value: str) -> str:
        try:
            ZoneInfo(value)
        except (ValueError, ZoneInfoNotFoundError) as exc:
            message = "MP_CRM_TIME_ZONE must name an IANA time zone"
            raise ValueError(message) from exc
        return value

    @field_validator("trusted_proxies")
    @classmethod
    def validate_trusted_proxies(cls, value: tuple[str, ...]) -> tuple[str, ...]:
        # Only explicit addresses/networks, never wildcard trust or DNS names.
        return tuple(str(ip_network(item, strict=False)) for item in value)

    database_url: SecretStr = Field(
        default=SecretStr(
            "postgresql+psycopg://mp_crm_dev:local_only@127.0.0.1:55433/mp_crm_python",
        ),
        repr=False,
    )
    database_host: str = Field(default="db", min_length=1)
    database_port: int = Field(default=5432, ge=1, le=65535)
    database_name: str = Field(default="mp_crm", min_length=1)
    database_user: str = Field(default="mp_crm", min_length=1)
    database_password: SecretStr | None = Field(default=None, repr=False)
    database_pool_size: int = Field(default=5, ge=1, le=20)
    database_max_overflow: int = Field(default=2, ge=0, le=20)
    database_pool_timeout_seconds: float = Field(default=5.0, gt=0, le=30)
    database_probe_timeout_seconds: float = Field(default=2.0, gt=0, le=10)
    publisher_url: str = ""
    restore_url: str = ""
    restore_publisher_role: str = Field(
        default="", pattern=r"^([a-z][a-z0-9_]{0,62})?$"
    )

    @field_validator("publisher_url", "restore_url")
    @classmethod
    def validate_publisher_url(cls, value: str) -> str:
        if not value:
            return value
        try:
            parsed = urlsplit(value)
            port_valid = parsed.port != 0
        except ValueError:
            message = "Publisher URL must have a valid HTTP host and port"
            raise ValueError(message) from None
        if (
            value != value.strip()
            or parsed.scheme not in {"http", "https"}
            or not parsed.hostname
            or not port_valid
            or parsed.username
            or parsed.password
            or parsed.path not in {"", "/"}
            or parsed.query
            or parsed.fragment
        ):
            message = "Publisher URL must be an explicit internal HTTP origin"
            raise ValueError(message)
        return value.rstrip("/")

    cache_redis_host: str = ""
    cache_redis_port: int = Field(default=6379, ge=1, le=65535)
    cache_redis_password: SecretStr = Field(default=SecretStr(""), repr=False)
    # URL validation uses the already validated structured connection fields.
    cache_redis_url: SecretStr = Field(default=SecretStr(""), repr=False)
    cache_namespace: str = Field(
        default="", pattern=r"^([A-Za-z0-9][A-Za-z0-9_-]{0,63})?$"
    )
    cache_timeout_seconds: float = Field(default=0.1, gt=0, le=5)
    cache_max_connections: int = Field(default=10, ge=1, le=100)
    cache_policy_inputs_enabled: bool = False
    cache_policy_inputs_ttl_seconds: float = Field(
        default=60, gt=0, allow_inf_nan=False
    )

    @field_validator("cache_redis_url")
    @classmethod
    def resolve_cache_url(cls, value: SecretStr, info: ValidationInfo) -> SecretStr:
        host = info.data.get("cache_redis_host")
        raw = value.get_secret_value()
        if raw:
            if host:
                message = "Redis URL conflicts with structured Redis host"
                raise ValueError(message)
            split_cache_redis_url(raw)
            return value
        port = info.data.get("cache_redis_port")
        password = info.data.get("cache_redis_password")
        if not host or port is None or password is None:
            return value
        secret = password.get_secret_value()
        credentials = f":{quote(secret, safe='')}@" if secret else ""
        return SecretStr(f"redis://{credentials}{host}:{port}/0")

    @field_validator("cache_redis_host")
    @classmethod
    def validate_cache_host(cls, value: str) -> str:
        if not value:
            return value
        message = "Redis host must be a hostname or IP address without a port"
        if ":" in value:
            if value.startswith("[") and value.endswith("]"):
                value = value[1:-1]
            try:
                address = IPv6Address(value)
            except ValueError:
                raise ValueError(message) from None
            if address.scope_id is not None:
                raise ValueError(message)
            return f"[{address}]"
        hostname = value.removesuffix(".")
        if len(hostname) > MAX_DNS_HOSTNAME_LENGTH or not all(
            re.fullmatch(r"[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?", label)
            for label in hostname.split(".")
        ):
            raise ValueError(message)
        return value

    auth_web_origin: str = "http://127.0.0.1:3201"
    auth_cookie_name: str = Field(
        default="mp_crm_python_session", pattern=r"^[A-Za-z][A-Za-z0-9_-]{0,63}$"
    )
    session_idle_minutes: int = Field(default=60, ge=5, le=1440)
    session_absolute_hours: int = Field(default=24, ge=1, le=720)
    workflow_http_origins: tuple[str, ...] = ()
    file_storage_root: Path = Path("var/files")
    file_max_bytes: int = Field(default=10_485_760, ge=1, le=52_428_800)
    s3_endpoint: str = ""
    s3_bucket: str = ""
    s3_region: str = "us-east-1"
    s3_access_key: SecretStr | None = Field(default=None, repr=False)
    s3_secret_key: SecretStr | None = Field(default=None, repr=False)
    s3_session_token: SecretStr | None = Field(default=None, repr=False)

    @model_validator(mode="after")
    def validate_storage(self) -> Settings:
        configured = bool(self.s3_bucket or self.s3_endpoint)
        if configured:
            endpoint = urlsplit(self.s3_endpoint)
            if (
                endpoint.scheme not in {"http", "https"}
                or not endpoint.hostname
                or endpoint.username
                or endpoint.password
                or endpoint.query
                or endpoint.fragment
                or not self.s3_bucket
                or "/" in self.s3_bucket
                or self.s3_access_key is None
                or self.s3_secret_key is None
                or not self.s3_access_key.get_secret_value()
                or not self.s3_secret_key.get_secret_value()
            ):
                message = "S3 requires a valid endpoint, bucket and credentials"
                raise ValueError(message)
        return self

    workflow_http_bearer_tokens: dict[str, SecretStr] = Field(
        default_factory=dict, repr=False
    )

    @field_validator("workflow_http_origins")
    @classmethod
    def validate_http_origins(cls, value: tuple[str, ...]) -> tuple[str, ...]:
        return tuple(normalized_origin(origin) for origin in value)

    @field_validator("workflow_http_bearer_tokens")
    @classmethod
    def validate_http_token_origins(
        cls, value: dict[str, SecretStr]
    ) -> dict[str, SecretStr]:
        return {normalized_origin(origin): token for origin, token in value.items()}

    @property
    def auth_web_origins(self) -> tuple[str, ...]:
        configured = self.auth_web_origin
        origin = urlsplit(configured)
        if self.env is not Environment.DEVELOPMENT or origin.scheme != "http":
            return (configured,)
        aliases = {"localhost": "127.0.0.1", "127.0.0.1": "localhost"}
        alias = aliases.get(origin.hostname or "")
        if alias is None:
            return (configured,)
        port = f":{origin.port}" if origin.port is not None else ""
        return (configured, f"http://{alias}{port}")

    @field_validator("auth_web_origin")
    @classmethod
    def validate_auth_origin(cls, value: str) -> str:
        return normalized_origin(value)

    @model_validator(mode="after")
    def validate_runtime_policy(self) -> Settings:
        if self.database_password is not None:
            if "database_url" in self.model_fields_set:
                message = "database URL conflicts with structured password"
                raise ValueError(message)
            password = self.database_password.get_secret_value()
            if not password:
                message = "database password must not be empty"
                raise ValueError(message)
            url = URL.create(
                "postgresql+psycopg",
                username=self.database_user,
                password=password,
                host=self.database_host,
                port=self.database_port,
                database=self.database_name,
            )
            # SQLAlchemy leaves spaces literal, but native PostgreSQL listeners
            # pass the same URI to libpq, which requires percent-encoded spaces.
            uri = url.render_as_string(hide_password=False).replace(" ", "%20")
            object.__setattr__(
                self,
                "database_url",
                SecretStr(uri),
            )
        if self.session_idle_minutes > self.session_absolute_hours * 60:
            message = "Session idle timeout must not exceed its absolute timeout"
            raise ValueError(message)
        if self.env is Environment.PRODUCTION and not self.auth_web_origin.startswith(
            "https://"
        ):
            message = "Production authentication requires an explicit HTTPS origin"
            raise ValueError(message)
        return self

    # Publication requires an explicit atomic current-source directory.
    configuration_source_root: Path | None = None

    @field_validator("configuration_source_root")
    @classmethod
    def validate_source_root(cls, value: Path | None) -> Path | None:
        if value is not None and not value.is_absolute():
            message = "configuration source root must be an absolute path"
            raise ValueError(message)
        return value

    @field_validator("database_url", mode="before")
    @classmethod
    def validate_database_url(cls, value: object) -> object:
        """Accept only the async-capable Psycopg PostgreSQL dialect."""
        raw_value = value.get_secret_value() if isinstance(value, SecretStr) else value
        if not isinstance(raw_value, str):
            msg = "database URL must be a PostgreSQL TCP DSN"
            raise ValueError(msg)  # noqa: TRY004 - Pydantic must emit ValidationError.
        if raw_value != raw_value.strip():
            msg = "database URL must not have leading or trailing whitespace"
            raise ValueError(msg)
        if not raw_value.startswith("postgresql+psycopg://"):
            msg = "database URL must use postgresql+psycopg://"
            raise ValueError(msg)
        try:
            TypeAdapter(PostgresDsn).validate_python(raw_value)
        except ValidationError:
            msg = "database URL must be a valid PostgreSQL TCP DSN"
            raise ValueError(msg) from None
        return value


def load_settings(env_file: Path | None = None) -> Settings:
    """Load defaults, an explicit dotenv file, then process environment values."""
    if env_file is not None and not env_file.is_file():
        msg = f"Explicit environment file does not exist: {env_file}"
        raise FileNotFoundError(msg)
    file_values: dict[str, object] = {}
    if env_file is not None:
        file_values = cast(
            "dict[str, object]",
            DotEnvSettingsSource(Settings, env_file=env_file)(),
        )
    process_values = cast("dict[str, object]", EnvSettingsSource(Settings)())
    return Settings.model_validate(file_values | process_values)
