"""Apply metadata through its publication owner before admitting work."""

from __future__ import annotations

import logging
import os
import secrets
import stat
from contextlib import suppress
from http import HTTPStatus
from typing import TYPE_CHECKING
from uuid import uuid4

import httpx

from mp_crm.api.publication_proxy import STARTUP_PATH
from mp_crm.core.configuration.administration import ConfigurationAdministration
from mp_crm.core.configuration.errors import (
    ConfigurationUnavailableError,
    SchemaRebuildRequiredError,
)
from mp_crm.resources.source_repair import ordinary_directory

if TYPE_CHECKING:
    from pathlib import Path

    from dishka import AsyncContainer

    from mp_crm.core.config import Settings


_CREDENTIAL_FILENAME = ".startup-token"
_TOKEN_BYTES = 32


def startup_token(root: Path, *, initialize: bool = False) -> str:
    """A private shared-volume credential, independent of user and database tokens."""
    directory = ordinary_directory(root)
    target = directory / _CREDENTIAL_FILENAME
    if initialize and not target.exists():
        temporary = directory / (".startup-token-" + uuid4().hex)
        descriptor = os.open(temporary, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        try:
            with os.fdopen(descriptor, "wb") as stream:
                stream.write(secrets.token_hex(_TOKEN_BYTES).encode("ascii"))
                stream.flush()
                os.fsync(stream.fileno())
            # Concurrent publishers initialize this key exactly once.
            with suppress(FileExistsError):
                if os.name == "nt":
                    # Windows rename fails when the destination already exists.
                    temporary.rename(target)
                else:
                    os.link(temporary, target)
        finally:
            temporary.unlink(missing_ok=True)
    if target.is_symlink() or target.is_junction():
        raise ConfigurationUnavailableError
    descriptor = os.open(
        target,
        os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0),
    )
    with os.fdopen(descriptor, "rb") as stream:
        info = os.fstat(stream.fileno())
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_size != 2 * _TOKEN_BYTES
            or (os.name != "nt" and info.st_mode & 0o077)
        ):
            raise ConfigurationUnavailableError
        value = stream.read(2 * _TOKEN_BYTES + 1)
    if len(value) != 2 * _TOKEN_BYTES or any(
        ch not in b"0123456789abcdef" for ch in value
    ):
        raise ConfigurationUnavailableError
    return value.decode("ascii")


async def load_startup_metadata(settings: Settings, container: AsyncContainer) -> None:
    root = settings.configuration_source_root
    if root is None:
        return
    if settings.publisher_url:
        # Never pass browser cookies, use HTTP proxy settings, or follow redirects.
        async with httpx.AsyncClient(
            timeout=60, follow_redirects=False, trust_env=False
        ) as client:
            response = await client.post(
                settings.publisher_url + STARTUP_PATH,
                headers={"X-MP-Startup-Token": startup_token(root)},
            )
        if response.status_code != HTTPStatus.NO_CONTENT:
            raise ConfigurationUnavailableError
        return
    administration = await container.get(ConfigurationAdministration)
    try:
        await administration.load_on_start()
    except SchemaRebuildRequiredError as error:
        logging.getLogger(__name__).warning("%s", error)
