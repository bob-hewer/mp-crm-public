"""Runtime configuration tests."""

from pathlib import Path

import pytest
from pydantic import ValidationError
from sqlalchemy.engine import make_url

from mp_crm.core.config import Environment, LogLevel, Settings, load_settings

FILE_PORT = 4201
PROCESS_PORT = 5201
SHARED_DATABASE_PORT = 6432
DEFAULT_DATABASE_PORT = 5432


def test_blank_s3_environment_disables_external_storage(tmp_path: Path) -> None:
    env_file = tmp_path / "storage.env"
    env_file.write_text(
        "MP_CRM_S3_ENDPOINT=\nMP_CRM_S3_BUCKET=\nMP_CRM_S3_ACCESS_KEY=\n"
        "MP_CRM_S3_SECRET_KEY=\nMP_CRM_S3_SESSION_TOKEN=\n",
        encoding="utf-8",
    )
    settings = load_settings(env_file)
    assert settings.s3_endpoint == ""
    assert settings.s3_bucket == ""


@pytest.mark.parametrize(
    "values",
    [
        {"s3_endpoint": "https://storage.example.com"},
        {"s3_bucket": "bucket"},
        {"s3_endpoint": "https://storage.example.com", "s3_bucket": "bucket"},
        {
            "s3_endpoint": "https://storage.example.com",
            "s3_bucket": "bucket",
            "s3_access_key": "test-access",
            "s3_secret_key": "",
        },
    ],
)
def test_partial_s3_configuration_fails(values: dict[str, object]) -> None:
    with pytest.raises(ValidationError):
        Settings.model_validate(values)


@pytest.mark.parametrize(
    "endpoint",
    [
        "https://user:test-secret@storage.example.com",
        "https://storage.example.com/?secret=test-secret",
        "https://storage.example.com/#test-secret",
        "file:///private/storage",
    ],
)
def test_s3_invalid_endpoint_fails_without_secret_leak(endpoint: str) -> None:
    with pytest.raises(ValidationError) as caught:
        Settings.model_validate(
            {
                "s3_endpoint": endpoint,
                "s3_bucket": "bucket",
                "s3_access_key": "test-access",
                "s3_secret_key": "test-secret",
            }
        )
    assert "test-secret" not in str(caught.value)


def test_valid_s3_configuration_never_represents_credentials() -> None:
    settings = Settings.model_validate(
        {
            "s3_endpoint": "https://storage.example.com",
            "s3_bucket": "bucket",
            "s3_access_key": "test-access",
            "s3_secret_key": "test-secret",
            "s3_session_token": "test-session",
        }
    )
    assert settings.s3_bucket == "bucket"
    assert all(
        value not in repr(settings)
        for value in ("test-access", "test-secret", "test-session")
    )


def test_explicit_env_file_is_loaded(tmp_path: Path) -> None:
    env_file = tmp_path / "server.env"
    env_file.write_text(
        "MP_CRM_ENV=test\nMP_CRM_PORT=4201\nMP_CRM_LOG_LEVEL=DEBUG\n",
        encoding="utf-8",
    )

    settings = load_settings(env_file)

    assert settings.env is Environment.TEST
    assert settings.port == FILE_PORT
    assert settings.log_level is LogLevel.DEBUG


def test_process_environment_overrides_explicit_file(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    env_file = tmp_path / "server.env"
    env_file.write_text("MP_CRM_PORT=4201\n", encoding="utf-8")
    monkeypatch.setenv("MP_CRM_PORT", "5201")

    assert load_settings(env_file).port == PROCESS_PORT


def test_missing_explicit_env_file_is_an_error(tmp_path: Path) -> None:
    with pytest.raises(FileNotFoundError, match="Explicit environment file"):
        load_settings(tmp_path / "missing.env")


def test_implicit_dotenv_is_not_loaded(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    (tmp_path / ".env").write_text("MP_CRM_PORT=5201\n", encoding="utf-8")
    monkeypatch.chdir(tmp_path)

    assert load_settings().port != PROCESS_PORT


def test_default_and_example_database_urls_are_accepted(tmp_path: Path) -> None:
    expected_database_url = (
        "postgresql+psycopg://mp_crm_dev:local_only@127.0.0.1:55433/mp_crm_python"
    )
    env_file = tmp_path / "server.env"
    env_file.write_text(
        f"MP_CRM_DATABASE_URL={expected_database_url}\n",
        encoding="utf-8",
    )

    assert load_settings().database_url.get_secret_value() == expected_database_url
    assert load_settings(env_file).database_url.get_secret_value() == (
        expected_database_url
    )


@pytest.mark.parametrize("invalid_port", ["0", "65536", "not-a-port"])
def test_invalid_port_is_an_error(
    invalid_port: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("MP_CRM_PORT", invalid_port)

    with pytest.raises(ValidationError):
        load_settings()


@pytest.mark.parametrize(
    "database_url",
    [
        " postgresql+psycopg://u:S3CR3T@h/d",
        "postgresql+psycopg://u:S3CR3T@h/d ",
        "POSTGRESQL+PSYCOPG://u:S3CR3T@h/d",
        "postgresql://u:S3CR3T@h/d",
        "postgresql+psycopg://u:S3CR3T@h:not-a-port/d",
        "postgresql+psycopg://u:S3CR3T@h:65536/d",
    ],
)
def test_invalid_database_url_does_not_reveal_secret(
    database_url: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("MP_CRM_DATABASE_URL", database_url)

    with pytest.raises(ValidationError) as caught:
        load_settings()

    assert "S3CR3T" not in str(caught.value)
    assert database_url not in str(caught.value)


@pytest.mark.parametrize("database_url", [None, 123])
def test_non_string_database_url_is_a_validation_error(database_url: object) -> None:
    with pytest.raises(ValidationError) as caught:
        Settings.model_validate({"database_url": database_url})

    assert str(database_url) not in str(caught.value)


def test_percent_encoded_database_password_is_preserved(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    database_url = "postgresql+psycopg://u:p%40ss@h:5432/d?sslmode=require"
    monkeypatch.setenv("MP_CRM_DATABASE_URL", database_url)

    settings = load_settings()

    assert settings.database_url.get_secret_value() == database_url


def test_structured_database_connection_encodes_password_and_target() -> None:
    raw_value = "p@ss:/#?%$ with space"
    settings = Settings.model_validate(
        {
            "database_host": "shared-db",
            "database_port": SHARED_DATABASE_PORT,
            "database_name": "mp_crm",
            "database_user": "operator",
            "database_password": raw_value,
        }
    )

    url = settings.database_url.get_secret_value()
    parsed = make_url(url)
    assert parsed.drivername == "postgresql+psycopg"
    assert parsed.host == "shared-db"
    assert parsed.port == SHARED_DATABASE_PORT
    assert parsed.database == "mp_crm"
    assert parsed.username == "operator"
    assert parsed.password == raw_value
    assert raw_value not in repr(settings)


def test_structured_process_environment_uses_internal_default_target(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("MP_CRM_DATABASE_URL", raising=False)
    monkeypatch.setenv("MP_CRM_DATABASE_USER", "operator")
    monkeypatch.setenv("MP_CRM_DATABASE_PASSWORD", "local_only")

    parsed = make_url(load_settings().database_url.get_secret_value())
    assert parsed.host == "db"
    assert parsed.port == DEFAULT_DATABASE_PORT
    assert parsed.database == "mp_crm"
    assert parsed.username == "operator"


def test_structured_database_connection_rejects_empty_password() -> None:
    with pytest.raises(ValidationError):
        Settings.model_validate({"database_password": ""})


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("database_host", ""),
        ("database_port", 0),
        ("database_port", 65536),
        ("database_user", ""),
    ],
)
def test_invalid_structured_database_settings_hide_password(
    field: str, value: str | int
) -> None:
    raw_value = "secret-not-for-validation-output"
    with pytest.raises(ValidationError) as caught:
        Settings.model_validate({field: value, "database_password": raw_value})

    assert raw_value not in str(caught.value)


def test_database_url_and_structured_password_cannot_be_combined() -> None:
    raw_value = "secret-in-error"
    with pytest.raises(ValidationError) as caught:
        Settings.model_validate(
            {
                "database_url": "postgresql+psycopg://u:other@db/mp_crm",
                "database_password": raw_value,
            }
        )
    assert raw_value not in str(caught.value)
