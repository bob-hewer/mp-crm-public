"""Pytest bootstrap that isolates settings and generated state."""

import os
from collections.abc import Iterator
from pathlib import Path
from tempfile import mkdtemp

import pytest

from tests.identity_database import owned_database
from tests.test_identity_postgres import identity_templates

TEST_DATABASE_ENV = "MP_CRM_TEST_DATABASE_URL"
TEST_SERVICE_ENV = {
    TEST_DATABASE_ENV,
    "MP_CRM_TEST_REDIS_URL",
    "MP_CRM_TEST_POSTGRES_CONTAINER",
}


def allocate_basetemp(runtime_parent: Path) -> Path:
    """Create one unique pytest temporary root under the external runtime area."""
    runtime_parent.mkdir(parents=True, exist_ok=True)
    return Path(mkdtemp(prefix="python-pytest-", dir=runtime_parent))


@pytest.fixture(scope="session", autouse=True)
def isolated_database_worker() -> Iterator[None]:
    raw_url = os.environ.get(TEST_DATABASE_ENV)
    if raw_url is None:
        yield
        return
    # Tests using extensions or public tables need isolation between workers too.
    with owned_database(raw_url) as worker_url, pytest.MonkeyPatch.context() as patch:
        patch.setenv(TEST_DATABASE_ENV, worker_url)
        with identity_templates(worker_url):
            yield


@pytest.fixture(autouse=True)
def clean_process_settings(monkeypatch: pytest.MonkeyPatch) -> None:
    """Keep every test independent from owner-provided MP CRM settings."""
    for name in tuple(os.environ):
        if name.startswith("MP_CRM_") and name not in TEST_SERVICE_ENV:
            monkeypatch.delenv(name, raising=False)


@pytest.hookimpl(tryfirst=True)
def pytest_configure(config: pytest.Config) -> None:
    """Allocate a per-process temp root outside the server Docker context."""
    if config.option.basetemp is not None:
        return
    config.option.basetemp = allocate_basetemp(
        Path(__file__).resolve().parents[3] / ".runtime"
    )
