"""Compose prepared cache owners before accepting HTTP or worker operations."""

from collections.abc import AsyncGenerator, Awaitable, Callable
from contextlib import AsyncExitStack, asynccontextmanager
from functools import partial
from importlib.metadata import version
from typing import Literal
from uuid import UUID

from dishka import AsyncContainer

from mp_crm.bootstrap.deployment_redis import CacheNamespace
from mp_crm.bootstrap.execution_runtime import prepared_execution
from mp_crm.bootstrap.system_resources import system_catalogue
from mp_crm.cache.redis_backend import RedisCacheBackend
from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.auth.i_session_repository import ISessionRepository
from mp_crm.core.auth.policy import AuthenticationPolicy
from mp_crm.core.auth.session_access import SessionAccess
from mp_crm.core.cache.i_backend import ICacheBackend
from mp_crm.core.cache.publication import PublicationStore
from mp_crm.core.cache.shared import SharedCache
from mp_crm.core.config import Settings
from mp_crm.core.configuration.i_repository import IConfigurationRepository
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.changes import Change
from mp_crm.core.product_version import product_version
from mp_crm.core.workflows.i_execution_repository import IWorkflowExecutionRepository
from mp_crm.core.workflows.i_repository import IWorkflowRepository
from mp_crm.orm.auth.prepared_runtime import PreparedAuthRuntime
from mp_crm.orm.auth.session_repository import SessionRepository
from mp_crm.orm.cache_revision_observer import CacheRevisionObserver
from mp_crm.orm.configuration.repository import ConfigurationRepository
from mp_crm.orm.database import Database
from mp_crm.orm.deployment_runtime import verify_deployment_runtime
from mp_crm.orm.execution.cache_revisions import domains_for_changes
from mp_crm.orm.execution.unit_of_work import ExecutionUnitOfWork
from mp_crm.orm.factory_schema import factory_digest
from mp_crm.orm.presentation.layout_repository import LayoutRepository
from mp_crm.orm.presentation.preference_repository import PreferenceRepository
from mp_crm.orm.presentation.prepared_preferences import PreparedPreferences
from mp_crm.orm.presentation.publication_runtime import PresentationPublicationRuntime
from mp_crm.orm.workflows.executions import WorkflowExecutionRepository
from mp_crm.orm.workflows.publication_runtime import WorkflowPublicationRuntime
from mp_crm.orm.workflows.repository import WorkflowRepository
from mp_crm.presentation.i_layout_repository import ILayoutRepository
from mp_crm.presentation.i_preference_repository import IPreferenceRepository
from mp_crm.records.metadata_publication import MetadataPublication
from mp_crm.records.registry import Registry


async def _bind_workflows(
    container: AsyncContainer, runtime: WorkflowPublicationRuntime
) -> None:
    executions = await container.get(IWorkflowExecutionRepository)
    repository = await container.get(IWorkflowRepository)
    if not isinstance(executions, WorkflowExecutionRepository) or not isinstance(
        repository, WorkflowRepository
    ):
        message = "Prepared workflow publication requires its persistence owners"
        raise TypeError(message)
    executions.configure_publication(runtime)
    repository.configure_publication(runtime)


async def _bind_presentation(
    container: AsyncContainer, runtime: PresentationPublicationRuntime
) -> None:
    layouts = await container.get(ILayoutRepository)
    configuration = await container.get(IConfigurationRepository)
    if not isinstance(layouts, LayoutRepository) or not isinstance(
        configuration, ConfigurationRepository
    ):
        message = "Prepared UI publication requires its persistence owners"
        raise TypeError(message)
    layouts.configure_publication(runtime)
    configuration.configure_publication(runtime)


async def _bind_authentication(
    container: AsyncContainer, runtime: PreparedAuthRuntime
) -> None:
    sessions = await container.get(ISessionRepository)
    if not isinstance(sessions, SessionRepository):
        message = "Prepared sessions require their persistence owner"
        raise TypeError(message)
    sessions.configure_publication(runtime.changed)
    access = await container.get(SessionAccess)
    access.configure_prepared_reads(runtime.sessions, runtime.sessions.prepare_actor)


async def _start_authentication(
    container: AsyncContainer,
    metadata: MetadataPublication,
    publication: PublicationStore,
    observer: CacheRevisionObserver,
    cleanup: AsyncExitStack,
) -> PreparedAuthRuntime:
    database = await container.get(Database)
    runtime = PreparedAuthRuntime(
        database.engine,
        await container.get(SharedCache),
        publication,
        metadata,
        await container.get(AuthenticationPolicy),
        await container.get(RecordAuthorization),
    )
    runtime.configure_revision_reader(
        partial(observer.current, wait_for_recovery=True),
        observe_commit=observer.after_commit,
    )
    cleanup.push_async_callback(runtime.close)
    await runtime.start()
    runtime.configure_revision_reader(
        observer.current, observe_commit=observer.after_commit
    )
    await _bind_authentication(container, runtime)
    return runtime


async def _bind_changes(
    container: AsyncContainer,
    metadata: MetadataPublication,
    presentation: PresentationPublicationRuntime | None = None,
    authentication: PreparedAuthRuntime | None = None,
    preferences: PreparedPreferences | None = None,
) -> None:
    async def changed(changes: tuple[Change, ...]) -> None:
        domains = domains_for_changes(changes)
        if "metadata" in domains:
            await metadata.refresh()
        if "ui" in domains and presentation is not None:
            await presentation.changed()
        if domains & {"identity", "metadata"} and authentication is not None:
            await authentication.changed()
        if preferences is not None and (
            "metadata" in domains
            or "preferences"
            in domains_for_changes(
                change
                for change in changes
                if change.event_type != "ui.preferences.update"
            )
        ):
            await preferences.refresh()

    uow = await container.get(IUnitOfWork)
    if not isinstance(uow, ExecutionUnitOfWork):
        message = "Prepared publication requires the execution commit boundary"
        raise TypeError(message)
    uow.configure_publication(changed)


async def _reconcile_publication(
    observer: CacheRevisionObserver,
    metadata: MetadataPublication,
    presentation: PresentationPublicationRuntime,
    authentication: PreparedAuthRuntime,
) -> None:
    await observer.after_commit()
    await metadata.refresh()
    await presentation.changed()
    await authentication.changed()


@asynccontextmanager
async def prepared_caches(
    container: AsyncContainer,
    *,
    role: Literal["api", "worker"] = "api",
    on_runtime_lost: Callable[[], None] | None = None,
    deployment: UUID | None = None,
) -> AsyncGenerator[Callable[[], Awaitable[None]] | None]:
    """No request path invokes startup, compilation or publication recovery."""
    binary_version = product_version(version("mp-crm-server"))
    database = await container.get(Database)
    async with database.engine.connect() as connection:
        await verify_deployment_runtime(
            connection,
            binary_version,
            factory_digest(system_catalogue().definitions()),
        )
    backend = await container.get(ICacheBackend)
    if not isinstance(backend, RedisCacheBackend):
        async with prepared_execution(
            container, on_runtime_lost, worker=role == "worker", deployment=deployment
        ):
            yield
        return
    settings = await container.get(Settings)
    cache = await container.get(SharedCache)
    namespace = await container.get(CacheNamespace)
    registry = await container.get(Registry)
    publication = PublicationStore(backend, namespace, settings.cache_timeout_seconds)
    async with AsyncExitStack() as cleanup:
        observer = CacheRevisionObserver(
            database.engine,
            capacity=settings.database_pool_size + settings.database_max_overflow,
        )
        cleanup.push_async_callback(observer.close)
        await observer.start()
        metadata = MetadataPublication(registry, database.engine, cache, publication)
        metadata.configure_revision_reader(observer.current)
        cleanup.push_async_callback(metadata.close)
        await metadata.start()
        workflows = WorkflowPublicationRuntime(database.engine, cache, publication)
        workflows.configure_revision_reader(observer.current)
        cleanup.push_async_callback(workflows.close)
        await workflows.start()
        await _bind_workflows(container, workflows)
        if role == "worker":
            # A worker does not serve HTTP sessions, layouts or preferences.
            # Record/step ACL continues through its current database owner.
            await _bind_changes(container, metadata)
            await cleanup.enter_async_context(
                prepared_execution(
                    container, on_runtime_lost, worker=True, deployment=deployment
                )
            )
            yield
            return
        presentation = PresentationPublicationRuntime(
            database.engine, registry, cache, publication
        )
        presentation.configure_revision_reader(observer.current)
        cleanup.push_async_callback(presentation.close)
        await presentation.start()
        await _bind_presentation(container, presentation)
        authentication = await _start_authentication(
            container, metadata, publication, observer, cleanup
        )
        preferences = PreparedPreferences(registry, database.engine, cache, publication)
        preferences.configure_revision_reader(observer.current)
        cleanup.push_async_callback(preferences.close)
        await preferences.start()
        preference_repository = await container.get(IPreferenceRepository)
        if not isinstance(preference_repository, PreferenceRepository):
            message = "Prepared preferences require their persistence owner"
            raise TypeError(message)
        preference_repository.configure_prepared(preferences)

        await _bind_changes(
            container, metadata, presentation, authentication, preferences
        )
        await cleanup.enter_async_context(
            prepared_execution(container, on_runtime_lost, deployment=deployment)
        )

        yield partial(
            _reconcile_publication, observer, metadata, presentation, authentication
        )
