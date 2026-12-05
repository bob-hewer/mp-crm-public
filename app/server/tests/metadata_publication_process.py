"""Real publication subprocess with deterministic test-only kill gates."""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
from pathlib import Path
from typing import TYPE_CHECKING
from unittest.mock import patch
from uuid import UUID

from mp_crm.bootstrap.container import create_container
from mp_crm.core.config import Settings
from mp_crm.core.configuration.administration import ConfigurationAdministration
from mp_crm.core.configuration.i_repository import IConfigurationRepository
from mp_crm.core.configuration.i_source_archive import ISourceArchive
from mp_crm.records.schema import SchemaApplier

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncConnection

    from mp_crm.core.configuration.bundle import ConfigurationBundle
    from mp_crm.records.models import ObjectDefinition
    from mp_crm.records.publication_options import PublicationOptions


async def pause(point: str) -> None:
    print(json.dumps({"paused": point, "pid": os.getpid()}), flush=True)  # noqa: T201 - subprocess handshake.
    await asyncio.Event().wait()


async def run(config: Path, point: str) -> None:
    raw = json.loads(await asyncio.to_thread(config.read_text, encoding="utf-8"))
    settings = Settings.model_validate(raw["settings"])
    actor = UUID(raw["actor"])
    candidate = json.loads(
        await asyncio.to_thread(Path(raw["candidate"]).read_text, encoding="utf-8")
    )
    container = create_container(settings)
    try:
        service = await container.get(ConfigurationAdministration)
        sources = await container.get(ISourceArchive)
        applier = await container.get(SchemaApplier)
        repository = await container.get(IConfigurationRepository)
        prepare, apply, activate = (
            sources.prepare,
            applier.apply_definitions,
            repository.activate,
        )

        async def gated_prepare(
            before: ConfigurationBundle, bundle: ConfigurationBundle
        ) -> None:
            if point == "before_prepare":
                await pause(point)
            await prepare(before, bundle)
            if point == "after_prepare":
                await pause(point)

        async def gated_apply(
            connection: AsyncConnection,
            definitions: list[ObjectDefinition],
            *,
            publication: PublicationOptions | None = None,
        ) -> None:
            await apply(connection, definitions, publication=publication)
            if point == "after_ddl":
                await pause(point)

        async def gated_activate(  # noqa: PLR0913 - mirror the production repository signature.
            bundle: ConfigurationBundle,
            expected_revision: str,
            actor_id: UUID,
            confirmed_field_ids: frozenset[UUID],
            *,
            destructive: bool = False,
            empty_schedule_fields: frozenset[UUID] = frozenset(),
            managed_owner: dict[str, str] | None = None,
        ) -> dict[str, object]:
            result = await activate(
                bundle,
                expected_revision,
                actor_id,
                confirmed_field_ids,
                destructive=destructive,
                empty_schedule_fields=empty_schedule_fields,
                managed_owner=managed_owner,
            )
            if point == "before_commit":
                await pause(point)
            return result

        print(json.dumps({"ready": os.getpid()}), flush=True)  # noqa: T201 - subprocess handshake.
        with (
            patch.object(sources, "prepare", side_effect=gated_prepare),
            patch.object(applier, "apply_definitions", side_effect=gated_apply),
            patch.object(repository, "activate", side_effect=gated_activate),
        ):
            plan = await service.preview(actor, candidate)
            result = await service.publish(
                actor,
                candidate,
                expected_revision=str(plan["baseRevision"]),
                expected_source_digest=str(plan["sourceDigest"]),
            )
        if point == "after_commit":
            await pause(point)
        print(json.dumps(result), flush=True)  # noqa: T201 - subprocess evidence.
    finally:
        await container.close()


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--point", default="none")
    arguments = parser.parse_args()
    loop_factory = asyncio.SelectorEventLoop if sys.platform == "win32" else None
    with asyncio.Runner(loop_factory=loop_factory) as runner:
        runner.run(run(arguments.config, arguments.point))


if __name__ == "__main__":
    main()
