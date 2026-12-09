"""FastAPI application factory."""

import asyncio
from collections.abc import AsyncGenerator, Awaitable, Callable
from contextlib import asynccontextmanager
from importlib.metadata import version
from uuid import UUID

from dishka.integrations.fastapi import setup_dishka
from fastapi import FastAPI, Request
from starlette.middleware.cors import CORSMiddleware

from mp_crm.api.access_binding_routes import (
    group_roles_router,
    members_router,
    user_roles_router,
)
from mp_crm.api.access_catalogue_routes import groups_router, roles_router
from mp_crm.api.analytics_routes import router as analytics_router
from mp_crm.api.auth_headers import AuthHeadersMiddleware
from mp_crm.api.auth_routes import router as auth_router
from mp_crm.api.backup_routes import router as backup_router
from mp_crm.api.backup_upload_guard import BackupUploadGuard
from mp_crm.api.calendar_routes import router as calendar_router
from mp_crm.api.collaboration_routes import router as collaboration_router
from mp_crm.api.configuration_routes import router as configuration_router
from mp_crm.api.documentation_routes import router as documentation_router
from mp_crm.api.error_handlers import install_error_handlers
from mp_crm.api.execution_routes import router as execution_router
from mp_crm.api.field_editing_context import FieldEditingContextMiddleware
from mp_crm.api.field_editing_routes import router as field_editing_router
from mp_crm.api.field_retirement_routes import router as field_retirement_router
from mp_crm.api.health import router as health_router
from mp_crm.api.integration_event_routes import router as integration_event_router
from mp_crm.api.integration_routes import router as integration_router
from mp_crm.api.invitation_routes import router as invitation_router
from mp_crm.api.kanban_routes import router as kanban_router
from mp_crm.api.live_routes import router as live_router
from mp_crm.api.metadata_routes import router as metadata_router
from mp_crm.api.notification_routes import router as notification_router
from mp_crm.api.option_routes import router as option_router
from mp_crm.api.phone_defaults_routes import router as phone_defaults_router
from mp_crm.api.pipeline_routes import router as pipeline_router
from mp_crm.api.publication_proxy import PublicationProxy
from mp_crm.api.push_routes import router as push_router
from mp_crm.api.record_export_routes import router as record_export_router
from mp_crm.api.record_import_routes import router as record_import_router
from mp_crm.api.record_routes import router as record_router
from mp_crm.api.relation_routes import router as relation_router
from mp_crm.api.release_notice import router as release_notice_router
from mp_crm.api.resource_calendar_routes import router as resource_calendar_router
from mp_crm.api.resource_routes import router as resource_router
from mp_crm.api.role_policy_routes import router as role_policy_router
from mp_crm.api.schema_routes import router as schema_router
from mp_crm.api.session_boundary import SessionHttpBoundary
from mp_crm.api.task_board_routes import router as task_board_router
from mp_crm.api.task_dependency_routes import router as task_dependency_router
from mp_crm.api.ui_routes import router as ui_router
from mp_crm.api.user_routes import router as user_router
from mp_crm.api.workflow_action_routes import router as workflow_action_router
from mp_crm.api.workflow_execution_routes import router as workflow_execution_router
from mp_crm.api.workflow_human_routes import router as workflow_human_router
from mp_crm.api.workflow_routes import router as workflow_router
from mp_crm.api.workflow_webhook_routes import router as workflow_webhook_router
from mp_crm.bootstrap.container import create_container
from mp_crm.bootstrap.deployment_lifecycle import admitted_runtime
from mp_crm.bootstrap.metadata_startup import load_startup_metadata
from mp_crm.bootstrap.prepared_cache import prepared_caches
from mp_crm.core.config import Settings
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.identity.authorization import require_administrator
from mp_crm.core.identity.i_account_repository import IAccountRepository
from mp_crm.core.presentation.live_updates import LiveUpdateHub
from mp_crm.core.product_version import product_version
from mp_crm.orm.live_updates import listen_changes
from mp_crm.workers.crm_task_root_backfill import CrmTaskRootBackfill


def create_app(
    settings: Settings,
    *,
    apply_metadata: bool = False,
    on_runtime_lost: Callable[[], None] | None = None,
) -> FastAPI:
    """Build an isolated HTTP/WebSocket application from validated settings."""
    container = create_container(settings)

    sync_publication: Callable[[], Awaitable[None]] | None = None

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncGenerator[None]:
        nonlocal sync_publication
        try:
            async with admitted_runtime(container) as deployment:
                if apply_metadata and deployment is None:
                    await load_startup_metadata(settings, container)
                async with prepared_caches(
                    container, on_runtime_lost=on_runtime_lost, deployment=deployment
                ) as sync:
                    sync_publication = sync
                    hub = await container.get(LiveUpdateHub)
                    listener = asyncio.create_task(
                        listen_changes(settings.database_url.get_secret_value(), hub)
                    )
                    try:
                        yield
                    finally:
                        listener.cancel()
                        await asyncio.gather(listener, return_exceptions=True)
        finally:
            await container.close()
            app.state.dishka_container_closed = True

    app = FastAPI(
        title="MP CRM Python",
        version=product_version(version("mp-crm-server")),
        lifespan=lifespan,
        openapi_url=None,
        docs_url=None,
        redoc_url=None,
    )
    app.state.dishka_container_closed = False
    if settings.publisher_url:

        async def reconcile() -> None:
            if sync_publication is not None:
                await sync_publication()
            await (await container.get(CrmTaskRootBackfill)).finish()

        app.add_middleware(
            PublicationProxy,
            publisher_url=settings.publisher_url,
            restore_url=settings.restore_url,
            reconcile=reconcile,
        )

    async def authorize_archive(request: Request) -> None:
        boundary = await container.get(SessionHttpBoundary)
        accounts = await container.get(IAccountRepository)
        uow = await container.get(IUnitOfWork)

        async def check(actor: UUID) -> None:
            await uow.execute(lambda: require_administrator(accounts, actor), read=True)

        await boundary.execute(request, check, mutation=True, read=True)

    app.add_middleware(BackupUploadGuard, authorize=authorize_archive)
    _include_routers(app)
    for router in (
        health_router,
        release_notice_router,
        backup_router,
        configuration_router,
        field_retirement_router,
        resource_router,
        field_editing_router,
        analytics_router,
        pipeline_router,
        phone_defaults_router,
        task_board_router,
        task_dependency_router,
        resource_calendar_router,
        option_router,
        members_router,
        user_roles_router,
        group_roles_router,
        role_policy_router,
        groups_router,
        roles_router,
        record_export_router,
        record_import_router,
        record_router,
        notification_router,
        push_router,
    ):
        app.include_router(router)
    install_error_handlers(app)
    app.add_middleware(
        AuthHeadersMiddleware,
        file_max_bytes=settings.file_max_bytes,
        request_profiling_enabled=settings.request_profiling_enabled,
    )
    app.add_middleware(FieldEditingContextMiddleware)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.auth_web_origins,
        allow_credentials=True,
        allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE"],
        allow_headers=[
            "Content-Type",
            "Authorization",
            "X-CSRF-Token",
            "X-Field-Editing",
            "X-MP-Ignore-N8n-Trigger",
            "X-MP-Ignore-Workflows",
            "Idempotency-Key",
        ],
    )
    setup_dishka(container=container, app=app)
    return app


def _include_routers(app: FastAPI) -> None:
    app.include_router(documentation_router)
    app.include_router(execution_router)
    app.include_router(workflow_router)
    app.include_router(workflow_webhook_router)
    app.include_router(workflow_action_router)
    app.include_router(workflow_execution_router)
    app.include_router(workflow_human_router)
    app.include_router(kanban_router)
    app.include_router(calendar_router)
    app.include_router(collaboration_router)
    app.include_router(ui_router)
    app.include_router(relation_router)
    app.include_router(metadata_router)
    app.include_router(schema_router)
    app.include_router(auth_router)
    app.include_router(user_router)
    app.include_router(invitation_router)
    app.include_router(integration_router)
    app.include_router(integration_event_router)
    app.include_router(live_router)
