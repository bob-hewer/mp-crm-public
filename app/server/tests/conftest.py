"""Pytest bootstrap that isolates settings and generated state."""

import os
from pathlib import Path
from tempfile import mkdtemp

import pytest

TEST_DATABASE_ENV = "MP_CRM_TEST_DATABASE_URL"


def allocate_basetemp(runtime_parent: Path) -> Path:
    """Create one unique pytest temporary root under the external runtime area."""
    runtime_parent.mkdir(parents=True, exist_ok=True)
    return Path(mkdtemp(prefix="python-pytest-", dir=runtime_parent))


@pytest.fixture(autouse=True)
def clean_process_settings(monkeypatch: pytest.MonkeyPatch) -> None:
    """Keep every test independent from owner-provided MP CRM settings."""
    for name in tuple(os.environ):
        if name.startswith("MP_CRM_") and name != TEST_DATABASE_ENV:
            monkeypatch.delenv(name, raising=False)


@pytest.hookimpl(tryfirst=True)
def pytest_configure(config: pytest.Config) -> None:
    """Allocate a per-process temp root outside the server Docker context."""
    if config.option.basetemp is not None:
        return
    config.option.basetemp = allocate_basetemp(Path("../../.runtime"))
