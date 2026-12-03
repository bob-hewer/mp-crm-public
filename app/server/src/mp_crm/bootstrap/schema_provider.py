"""Constructor bindings for the single metadata preview path."""

from dishka import Provider, Scope

from mp_crm.core.metadata.i_schema_repository import ISchemaRepository
from mp_crm.core.metadata.schema_administration import SchemaAdministration
from mp_crm.orm.metadata.schema_repository import SchemaRepository


def create_schema_provider() -> Provider:
    provider = Provider(scope=Scope.APP)
    provider.provide(SchemaRepository, provides=ISchemaRepository)
    provider.provide(SchemaAdministration)
    return provider
