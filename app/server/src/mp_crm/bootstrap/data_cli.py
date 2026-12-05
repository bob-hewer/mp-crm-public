"""Trusted local administrative CLI for metadata-driven records."""

import argparse
import asyncio
import json
import sys
from collections.abc import Sequence
from pathlib import Path
from typing import cast
from uuid import UUID

from dishka import AsyncContainer
from pydantic import ValidationError
from sqlalchemy import select

from mp_crm.bootstrap.container import create_container
from mp_crm.core.config import load_settings
from mp_crm.core.configuration.i_repository import IConfigurationRepository
from mp_crm.core.contracts.value_shapes import is_object_array
from mp_crm.core.execution.errors import ExecutionError
from mp_crm.orm.calculations.locking import lock_calculations
from mp_crm.orm.collaboration.schema import install_collaboration
from mp_crm.orm.configuration.tables import resources
from mp_crm.orm.database import Database
from mp_crm.orm.execution.schema import ExecutionSchema
from mp_crm.orm.field_editing import install_field_editing
from mp_crm.orm.integrations.schema import IntegrationEventSchema
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.orm.workflows.schema import WorkflowSchema
from mp_crm.records import RecordReader, RecordWriter, SchemaApplier
from mp_crm.records.codec import encode
from mp_crm.records.errors import RecordError, fail_value
from mp_crm.records.models import RecordResult
from mp_crm.records.system_catalogue import SystemCatalogue
from mp_crm.resources.source_archive import FileSourceArchive


def build_parser() -> argparse.ArgumentParser:
    """Build the explicit schema and record administration command surface."""
    parser = argparse.ArgumentParser(
        description="MP CRM metadata record administration"
    )
    parser.add_argument("--env-file", type=Path)
    groups = parser.add_subparsers(dest="area", required=True)
    schema = groups.add_parser("schema").add_subparsers(dest="command", required=True)
    migrate = schema.add_parser(
        "migrate-resource-tree",
        help="Extract verified editable resources from the committed configuration",
    )
    migrate.add_argument("destination", type=Path)
    schema.add_parser(
        "workflow-apply",
        help="install execution/workflow storage without publishing records or layouts",
    )
    apply = schema.add_parser("apply")
    apply.add_argument("source", type=Path)
    apply.add_argument("--expected-revision")
    apply.add_argument("--expected-source-digest")
    apply.add_argument("--expected-layout-revision")
    apply.add_argument("--expected-layout-source-digest")
    plan = schema.add_parser("plan")
    plan.add_argument("source", type=Path)
    records = groups.add_parser("records").add_subparsers(dest="command", required=True)
    for command in ("create", "update"):
        item = records.add_parser(command)
        item.add_argument("object_key")
        if command == "update":
            item.add_argument("record_id", type=UUID)
            item.add_argument("expected_version", type=int)
        _add_values(item)
    for command in ("get", "archive", "restore"):
        item = records.add_parser(command)
        item.add_argument("object_key")
        item.add_argument("record_id", type=UUID)
        if command != "get":
            item.add_argument("expected_version", type=int)
    listed = records.add_parser("list")
    listed.add_argument("object_key")
    listed.add_argument("--limit", type=int, default=50)
    listed.add_argument("--offset", type=int, default=0)
    listed.add_argument("--filters-file", type=Path)
    return parser


def _add_values(parser: argparse.ArgumentParser) -> None:
    values = parser.add_mutually_exclusive_group(required=True)
    values.add_argument("--values-json")
    values.add_argument("--values-file", type=Path)


def _values(arguments: argparse.Namespace) -> dict[str, object]:
    raw = (
        arguments.values_json
        if arguments.values_json is not None
        else arguments.values_file.read_text(encoding="utf-8")
    )
    parsed = json.loads(raw)
    if not isinstance(parsed, dict):
        fail_value("values must be a JSON object")
    return cast("dict[str, object]", parsed)


def _filters_file(arguments: argparse.Namespace) -> list[object] | None:
    if arguments.filters_file is None:
        return None
    try:
        raw = arguments.filters_file.read_text(encoding="utf-8")
    except OSError as error:
        message = f"Cannot read filters file: {error}"
        raise ValueError(message) from None
    try:
        value: object = json.loads(raw)
    except json.JSONDecodeError as error:
        message = f"Invalid JSON in filters file: {error.msg}"
        raise ValueError(message) from None
    if not is_object_array(value):
        message = "filters must be a JSON array"
        raise ValueError(message)
    return value


def _result(value: RecordResult) -> dict[str, object]:
    return {
        "objectKey": value.object_key,
        "id": str(value.id),
        "version": value.version,
        "createdAt": encode(value.created_at),
        "updatedAt": encode(value.updated_at),
        "deletedAt": encode(value.deleted_at),
        "values": {key: encode(item) for key, item in value.values.items()},
    }


async def run(arguments: argparse.Namespace, container: AsyncContainer) -> object:
    """Route CLI commands exclusively through application services."""
    if arguments.area == "schema":
        if arguments.command == "migrate-resource-tree":
            repository = await container.get(IConfigurationRepository)
            uow = await container.get(SqlAlchemyUnitOfWork)
            factory = await container.get(SystemCatalogue)

            async def migrate() -> dict[str, object]:
                await lock_calculations(uow.session)
                applied = await repository.export()
                destination = await asyncio.to_thread(
                    Path(arguments.destination).absolute
                )
                created = not await asyncio.to_thread((destination / "metadata").is_dir)
                store = FileSourceArchive(destination, factory.definitions())
                committed = await uow.session.scalar(
                    select(resources.c.source_digest).where(resources.c.singleton == 1)
                )
                await store.recover_pending(committed)
                await store.rebase_install(applied)
                return {"created": created, "sourceDigest": applied.digest}

            return await uow.execute(migrate)
        if arguments.command == "workflow-apply":
            database = await container.get(Database)
            async with database.engine.begin() as connection:
                execution_created = await ExecutionSchema.install(connection)
                workflow_created = await WorkflowSchema.install(connection)
                await IntegrationEventSchema.install(connection)
                await install_collaboration(connection)
                await install_field_editing(connection)
            return {
                "executionCreated": execution_created,
                "workflowCreated": workflow_created,
            }
        applier = await container.get(SchemaApplier)
        if arguments.command == "plan":
            return await applier.preview(arguments.source)
        return {
            "applied": await applier.apply(
                arguments.source,
                expected_revision=arguments.expected_revision,
                expected_source_digest=arguments.expected_source_digest,
                expected_layout_revision=arguments.expected_layout_revision,
                expected_layout_source_digest=arguments.expected_layout_source_digest,
            )
        }
    writer, reader = (
        await container.get(RecordWriter),
        await container.get(RecordReader),
    )
    return await _record_command(arguments, writer, reader)


async def _record_command(
    arguments: argparse.Namespace, writer: RecordWriter, reader: RecordReader
) -> object:
    """Execute a record command through its application service."""
    if arguments.command == "create":
        return _result(await writer.create(arguments.object_key, _values(arguments)))
    if arguments.command == "get":
        return _result(await reader.get(arguments.object_key, arguments.record_id))
    if arguments.command == "list":
        return [
            _result(item)
            for item in await reader.list(
                arguments.object_key,
                arguments.limit,
                arguments.offset,
                filters=_filters_file(arguments),
            )
        ]
    if arguments.command == "update":
        return _result(
            await writer.update(
                arguments.object_key,
                arguments.record_id,
                arguments.expected_version,
                _values(arguments),
            )
        )
    if arguments.command == "archive":
        return _result(
            await writer.archive(
                arguments.object_key, arguments.record_id, arguments.expected_version
            )
        )
    return _result(
        await writer.restore(
            arguments.object_key, arguments.record_id, arguments.expected_version
        )
    )


def main(argv: Sequence[str] | None = None) -> None:
    """Run one command and always close its DI container and database engine."""
    parser = build_parser()
    arguments = parser.parse_args(argv)
    try:
        settings = load_settings(arguments.env_file)
    except (FileNotFoundError, ValidationError) as error:
        parser.error(str(error))

    async def execute() -> object:
        container = create_container(settings)
        try:
            return await run(arguments, container)
        finally:
            await container.close()

    try:
        sys.stdout.write(
            json.dumps(asyncio.run(execute()), ensure_ascii=False, default=str) + "\n"
        )
    except (RecordError, ExecutionError, ValueError, json.JSONDecodeError) as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()
