"""One explicit composition root for configuration and live API metadata."""

from dishka import Provider, Scope

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.config import Settings
from mp_crm.core.configuration.administration import ConfigurationAdministration
from mp_crm.core.configuration.custom_options import CustomOptionCommands
from mp_crm.core.configuration.i_repository import IConfigurationRepository
from mp_crm.core.configuration.i_source_archive import ISourceArchive
from mp_crm.core.configuration.import_fields import ImportFields
from mp_crm.core.configuration.phone_defaults import PhoneDefaults
from mp_crm.core.configuration.public_resources import PublicResources
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.metadata.editor_catalogue import EditorCatalogue
from mp_crm.core.metadata.effective_catalogue import EffectiveCatalogue
from mp_crm.orm.configuration.backup_administration import BackupAdministration
from mp_crm.orm.configuration.backup_records import BackupRecordStore
from mp_crm.orm.configuration.backup_supplement import BackupSupplement
from mp_crm.orm.configuration.phone_defaults import PhoneDefaultsStore
from mp_crm.orm.configuration.repository import ConfigurationRepository
from mp_crm.orm.configuration.retirement_administration import (
    FieldRetirementAdministration,
)
from mp_crm.records.system_catalogue import SystemCatalogue
from mp_crm.resources.source_archive import FileSourceArchive
from mp_crm.workers.contact_migration_tasks import ContactMigrationTasks


def source_archive(settings: Settings, factory: SystemCatalogue) -> ISourceArchive:
    return FileSourceArchive(settings.configuration_source_root, factory.definitions())


def custom_option_commands(
    uow: IUnitOfWork,
    authorization: RecordAuthorization,
    repository: IConfigurationRepository,
    sources: ISourceArchive,
) -> CustomOptionCommands:
    return CustomOptionCommands(uow, authorization, repository, sources)


def create_configuration_provider() -> Provider:
    provider = Provider(scope=Scope.APP)
    provider.provide(PhoneDefaultsStore)
    provider.provide(PhoneDefaults)
    provider.provide(ContactMigrationTasks)
    provider.provide(ConfigurationRepository, provides=IConfigurationRepository)
    provider.provide(source_archive, provides=ISourceArchive)
    provider.provide(custom_option_commands, provides=CustomOptionCommands)
    for service in (
        ConfigurationAdministration,
        FieldRetirementAdministration,
        BackupRecordStore,
        BackupSupplement,
        BackupAdministration,
        ImportFields,
        EffectiveCatalogue,
        EditorCatalogue,
        PublicResources,
    ):
        provider.provide(service)
    return provider
