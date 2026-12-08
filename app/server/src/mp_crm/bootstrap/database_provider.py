"""Dishka registrations for SQLAlchemy persistence adapters."""

from collections.abc import AsyncGenerator

from dishka import Provider, Scope

from mp_crm.bootstrap.calculation_factories import calculation_runtime
from mp_crm.bootstrap.system_resources import system_catalogue, system_source_directory
from mp_crm.calculations.i_runtime import ICalculationRuntime
from mp_crm.core.access.crm_task_roots import CrmTaskRoots
from mp_crm.core.access.relations import AuthorizedRelations
from mp_crm.core.cache.shared import SharedCache
from mp_crm.core.collaboration.attachment_bindings import AttachmentBindings
from mp_crm.core.config import Settings
from mp_crm.core.contracts import IDatabaseProbe, IUnitOfWork
from mp_crm.core.execution.subscriptions import SubscriptionRegistry
from mp_crm.options.runtime import OptionRuntime
from mp_crm.orm import Database, DatabaseProbe, SqlAlchemyUnitOfWork
from mp_crm.orm.cache_proof import RuntimeCacheProof
from mp_crm.orm.execution.journal import TransactionJournal
from mp_crm.orm.execution.runtime_admission import RuntimeAdmission
from mp_crm.orm.execution.unit_of_work import ExecutionUnitOfWork
from mp_crm.orm.resource_calendar import ResourceStore
from mp_crm.orm.workflows.schema_guard import validate_workflow_candidates
from mp_crm.pipelines.runtime import PipelineRuntime
from mp_crm.records import RecordReader, RecordWriter, SchemaApplier
from mp_crm.records.field_editing import RecordEditGate
from mp_crm.records.field_validation import FieldValidation
from mp_crm.records.registry import Registry
from mp_crm.records.repository import RecordRepository
from mp_crm.records.system_catalogue import SystemCatalogue


async def database_resource(settings: Settings) -> AsyncGenerator[Database]:
    """Provide one engine lifecycle for the application container."""
    database = Database(settings)
    try:
        yield database
    finally:
        await database.close()


async def runtime_admission_resource(
    database: Database, settings: Settings
) -> AsyncGenerator[RuntimeAdmission]:
    runtime = RuntimeAdmission(
        database.engine,
        capacity=settings.database_pool_size + settings.database_max_overflow,
    )
    try:
        yield runtime
    finally:
        await runtime.close()


def unit_of_work(database: Database, runtime: RuntimeAdmission) -> SqlAlchemyUnitOfWork:
    return SqlAlchemyUnitOfWork(
        database.session_factory,
        before_operation=runtime.validate,
        before_prepared_read=runtime.require_ready,
    )


def application_unit_of_work(
    unit_of_work: SqlAlchemyUnitOfWork,
    journal: TransactionJournal,
    registry: Registry,
    cache_proof: RuntimeCacheProof,
) -> IUnitOfWork:
    return ExecutionUnitOfWork(
        unit_of_work, journal, registry=registry, cache_proof=cache_proof
    )


def record_repository(
    unit_of_work: SqlAlchemyUnitOfWork, registry: Registry
) -> RecordRepository:
    return RecordRepository(unit_of_work, registry)


def record_writer(  # noqa: PLR0913 - compose common writer dependencies
    unit_of_work: IUnitOfWork,
    registry: Registry,
    repository: RecordRepository,
    resources: ResourceStore,
    calculations: ICalculationRuntime,
    attachments: AttachmentBindings,
    editing: RecordEditGate,
    pipelines: PipelineRuntime,
    options: OptionRuntime,
    validation: FieldValidation,
    relations: AuthorizedRelations,
    crm_roots: CrmTaskRoots,
) -> RecordWriter:
    writer = RecordWriter(
        unit_of_work,
        registry,
        repository,
        resources=resources,
        calculations=calculations,
        attachments=attachments,
        editing=editing,
        pipelines=pipelines,
        options=options,
        validation=validation,
        relations=relations,
        crm_roots=crm_roots,
    )

    crm_roots.edges.configure_root_dates(
        lambda actor: crm_roots.flush_dates(writer, actor)
    )
    return writer


def record_reader(
    unit_of_work: IUnitOfWork,
    registry: Registry,
    repository: RecordRepository,
    calculations: ICalculationRuntime,
) -> RecordReader:
    return RecordReader(unit_of_work, registry, repository, calculations=calculations)


def schema_applier(  # noqa: PLR0913 - source publication and shared-cache invalidation
    database: Database,
    registry: Registry,
    catalogue: SystemCatalogue,
    subscriptions: SubscriptionRegistry,
    cache: SharedCache,
    settings: Settings,
) -> SchemaApplier:
    return SchemaApplier(
        database.engine,
        registry,
        catalogue,
        subscriptions=subscriptions,
        publication_cache=cache
        if settings.cache_redis_url.get_secret_value()
        else None,
        protected_source_root=system_source_directory(),
        candidate_validation=validate_workflow_candidates,
    )


def database_probe(
    database: Database, settings: Settings, runtime: RuntimeAdmission
) -> IDatabaseProbe:
    return DatabaseProbe(
        database,
        settings.database_probe_timeout_seconds,
        before_operation=runtime.validate,
    )


def runtime_cache_proof(registry: Registry) -> RuntimeCacheProof:
    return RuntimeCacheProof(registry)


def create_database_provider() -> Provider:
    provider = Provider(scope=Scope.APP)
    provider.provide(database_resource, provides=Database)
    provider.provide(runtime_admission_resource, provides=RuntimeAdmission)
    provider.provide(unit_of_work, provides=SqlAlchemyUnitOfWork)
    provider.provide(application_unit_of_work, provides=IUnitOfWork)
    provider.provide(database_probe, provides=IDatabaseProbe)
    provider.provide(Registry, provides=Registry)
    provider.provide(runtime_cache_proof, provides=RuntimeCacheProof)
    provider.provide(calculation_runtime, provides=ICalculationRuntime)
    provider.provide(system_catalogue, provides=SystemCatalogue)
    provider.provide(record_repository, provides=RecordRepository)
    provider.provide(record_writer, provides=RecordWriter)
    provider.provide(record_reader, provides=RecordReader)
    provider.provide(schema_applier, provides=SchemaApplier)
    return provider
