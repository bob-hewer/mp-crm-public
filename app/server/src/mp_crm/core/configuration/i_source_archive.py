"""File-backed metadata port. Operations are serialized by the publication lock."""

from collections.abc import Mapping
from pathlib import Path
from typing import Protocol

from mp_crm.core.configuration.bundle import ConfigurationBundle


class ISourceArchive(Protocol):
    async def recover_pending(self, committed_revision: str | None) -> None: ...
    async def recover(self, applied: ConfigurationBundle) -> None: ...
    async def rebase_install(self, applied: ConfigurationBundle) -> None: ...
    async def checkpoint(self) -> ConfigurationBundle: ...
    async def prepare(
        self,
        before: ConfigurationBundle,
        candidate: ConfigurationBundle,
        *,
        manual: bool = False,
        dirty: Mapping[Path, tuple[object | None, object | None]] | None = None,
    ) -> None: ...
    async def read(
        self, applied: ConfigurationBundle
    ) -> tuple[ConfigurationBundle, tuple[str, ...]]: ...
