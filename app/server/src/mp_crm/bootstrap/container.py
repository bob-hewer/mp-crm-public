"""Dishka composition root."""

from dishka import AsyncContainer, Provider, Scope, make_async_container

from mp_crm.bootstrap.access_provider import create_access_provider
from mp_crm.bootstrap.auth_provider import create_auth_provider
from mp_crm.bootstrap.cache_provider import create_cache_provider
from mp_crm.bootstrap.collaboration_provider import create_collaboration_provider
from mp_crm.bootstrap.configuration_provider import create_configuration_provider
from mp_crm.bootstrap.database_provider import create_database_provider
from mp_crm.bootstrap.execution_provider import create_execution_provider
from mp_crm.bootstrap.identity_provider import create_identity_provider
from mp_crm.bootstrap.integration_provider import create_integration_provider
from mp_crm.bootstrap.live_provider import create_live_provider
from mp_crm.bootstrap.option_provider import create_option_provider
from mp_crm.bootstrap.pipeline_provider import create_pipeline_provider
from mp_crm.bootstrap.presentation_provider import create_presentation_provider
from mp_crm.bootstrap.relation_provider import create_relation_provider
from mp_crm.bootstrap.schema_provider import create_schema_provider
from mp_crm.bootstrap.workflow_provider import create_workflow_provider
from mp_crm.core.config import Settings


def create_container(settings: Settings) -> AsyncContainer:
    provider = Provider(scope=Scope.APP)
    provider.provide(lambda: settings, provides=Settings)
    return make_async_container(
        provider,
        create_cache_provider(),
        create_live_provider(),
        create_configuration_provider(),
        create_database_provider(),
        create_identity_provider(),
        create_integration_provider(),
        create_auth_provider(),
        create_access_provider(),
        create_relation_provider(),
        create_schema_provider(),
        create_execution_provider(),
        create_presentation_provider(),
        create_workflow_provider(),
        create_collaboration_provider(),
        create_pipeline_provider(),
        create_option_provider(),
    )
