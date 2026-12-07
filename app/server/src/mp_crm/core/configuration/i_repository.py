"""Configuration database port; implementation joins the existing transaction."""

from typing import Protocol
from uuid import UUID

from mp_crm.core.configuration.bundle import ConfigurationBundle
from mp_crm.core.configuration.i_source_archive import ISourceArchive


class IConfigurationRepository(Protocol):
    async def mark_source_digest(self, revision: str) -> None: ...
    async def save_authored_resource(
        self,
        current: ConfigurationBundle,
        sources: ISourceArchive,
        section: str,
        document: dict[str, object],
    ) -> None: ...
    async def edit_baseline(self) -> ConfigurationBundle: ...
    def finalize_files_after_commit(
        self, sources: ISourceArchive, candidate: ConfigurationBundle
    ) -> None: ...
    async def export_operational(self) -> ConfigurationBundle: ...
    async def export(self) -> ConfigurationBundle: ...
    async def empty_schedule_field_ids(
        self, object_key: str, keys: frozenset[str]
    ) -> frozenset[UUID] | None: ...
    async def table_coloring(self, object_key: str) -> dict[str, object]: ...
    async def save_table_coloring(
        self,
        object_key: str,
        expected_revision: str,
        coloring: object,
        actor_id: UUID,
        sources: ISourceArchive,
    ) -> dict[str, object]: ...
    async def save_presentation_resources(
        self,
        current: ConfigurationBundle,
        changes: dict[str, object],
        actor_id: UUID,
        sources: ISourceArchive,
    ) -> dict[str, object]: ...
    async def preview(  # noqa: PLR0913 - explicit publication and retirement modes
        self,
        bundle: ConfigurationBundle,
        confirmed_field_ids: frozenset[UUID],
        *,
        manual: bool = False,
        destructive: bool = False,
        managed_owner: dict[str, str] | None = None,
        empty_schedule_fields: frozenset[UUID] = frozenset(),
    ) -> dict[str, object]: ...
    async def activate(  # noqa: PLR0913 - explicit publication transaction inputs.
        self,
        bundle: ConfigurationBundle,
        expected_revision: str,
        actor_id: UUID,
        confirmed_field_ids: frozenset[UUID],
        *,
        manual: bool = False,
        allow_migration: bool = True,
        destructive: bool = False,
        managed_owner: dict[str, str] | None = None,
        empty_schedule_fields: frozenset[UUID] = frozenset(),
    ) -> dict[str, object]: ...
    async def activate_operational(  # noqa: PLR0913 - explicit publication transaction inputs.
        self,
        bundle: ConfigurationBundle,
        expected_revision: str,
        actor_id: UUID,
        confirmed_field_ids: frozenset[UUID],
        *,
        allow_migration: bool = True,
        destructive: bool = False,
        managed_owner: dict[str, str] | None = None,
        empty_schedule_fields: frozenset[UUID] = frozenset(),
    ) -> dict[str, object]: ...
    async def resources(self) -> dict[str, object]: ...
