"""Container resolution must not depend on imports hidden behind TYPE_CHECKING."""

import asyncio
from collections.abc import Callable
from typing import get_type_hints

import pytest

from mp_crm.bootstrap.calculation_factories import calculation_runtime
from mp_crm.bootstrap.container import create_container
from mp_crm.bootstrap.execution_factories import (
    audit_repository,
    durable_jobs,
    job_administration,
)
from mp_crm.calculations.i_runtime import ICalculationRuntime
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_preview import AuthorizedRecordPreview
from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.core.access.relations import AuthorizedRelations
from mp_crm.core.auth.login_service import LoginService
from mp_crm.core.auth.session_access import SessionAccess
from mp_crm.core.config import Settings
from mp_crm.core.configuration.administration import ConfigurationAdministration
from mp_crm.core.execution.audit_reader import AuditReader
from mp_crm.core.execution.durable_jobs import DurableJobs
from mp_crm.core.execution.job_administration import JobAdministration
from mp_crm.core.identity.user_reader import UserReader
from mp_crm.orm.calculations.runtime import CalculationRuntime
from mp_crm.presentation.calendar_queries import CalendarQueries
from mp_crm.presentation.kanban_commands import KanbanCommands
from mp_crm.presentation.table_queries import TableQueries
from mp_crm.workers.host import WorkerHost


@pytest.mark.parametrize(
    "factory",
    [calculation_runtime, audit_repository, durable_jobs, job_administration],
)
def test_registered_factory_annotations_exist_at_runtime(
    factory: Callable[..., object],
) -> None:
    hints = get_type_hints(factory)
    assert "return" in hints
    assert "uow" in hints


def test_application_services_resolve_without_connecting_to_postgres() -> None:
    async def resolve() -> None:
        settings = Settings.model_validate(
            {
                "env": "test",
                "database_url": "postgresql+psycopg://test:test_only@127.0.0.1:1/test",
            }
        )
        container = create_container(settings)
        try:
            runtime = await container.get(ICalculationRuntime)
            assert isinstance(runtime, CalculationRuntime)
            services: tuple[type[object], ...] = (
                UserReader,
                LoginService,
                SessionAccess,
                AuthorizedRecordQueries,
                AuthorizedRecordCommands,
                AuthorizedRecordPreview,
                AuthorizedRelations,
                ConfigurationAdministration,
                TableQueries,
                CalendarQueries,
                KanbanCommands,
                AuditReader,
                DurableJobs,
                JobAdministration,
                WorkerHost,
            )
            for service in services:
                instance = await container.get(service)
                assert isinstance(instance, service)
                assert instance is await container.get(service)
        finally:
            await container.close()

    asyncio.run(resolve())
