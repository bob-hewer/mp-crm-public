"""Bind identity commands to the common record kernel, not to a User ORM model."""

from dishka import Provider, Scope

from mp_crm.bootstrap.record_command_ports import UserRecordCommands
from mp_crm.calculations.i_runtime import ICalculationRuntime
from mp_crm.core.access.administration import AdministrativeAuthorization
from mp_crm.core.access.i_access_repository import IAccessRepository
from mp_crm.core.auth.i_clock import IClock
from mp_crm.core.collaboration.attachment_bindings import AttachmentBindings
from mp_crm.core.config import Settings
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.task_notification_schedule import TaskNotificationScheduler
from mp_crm.core.identity.account_lookup import AccountLookup
from mp_crm.core.identity.bootstrap_administrator import BootstrapAdministrator
from mp_crm.core.identity.credential_verifier import CredentialVerifier
from mp_crm.core.identity.i_account_lookup import IAccountLookup
from mp_crm.core.identity.i_account_repository import IAccountRepository
from mp_crm.core.identity.i_api_credential_repository import IApiCredentialRepository
from mp_crm.core.identity.i_credential_repository import ICredentialRepository
from mp_crm.core.identity.i_invitation_cipher import IInvitationCipher
from mp_crm.core.identity.i_password_hasher import IPasswordHasher
from mp_crm.core.identity.initial_setup import IInitialSetupRepository, InitialSetup
from mp_crm.core.identity.invitations import IInvitationRepository, Invitations
from mp_crm.core.identity.password_reset import PasswordReset
from mp_crm.core.identity.record_accounts import RecordAccounts
from mp_crm.core.identity.user_administration import UserAdministration
from mp_crm.core.identity.user_reader import UserReader
from mp_crm.core.identity.user_state import USER_ENTITY_KEY
from mp_crm.core.identity.virtual_identities import VirtualIdentities
from mp_crm.options.runtime import OptionRuntime
from mp_crm.orm.auth.invitation_repository import InvitationRepository
from mp_crm.orm.cache_proof import RuntimeCacheProof
from mp_crm.orm.database import Database
from mp_crm.orm.identity.api_credentials import ApiCredentialRepository
from mp_crm.orm.identity.credential_repository import CredentialRepository
from mp_crm.orm.identity.initial_setup import InitialSetupRepository
from mp_crm.orm.identity.schema import IdentitySchema
from mp_crm.orm.resource_calendar import ResourceStore
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.presentation.i_preference_repository import IPreferenceRepository
from mp_crm.records.field_editing import RecordEditGate
from mp_crm.records.field_validation import FieldValidation
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.repository import RecordRepository
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.write_access import RecordWriteAccess
from mp_crm.records.writer import RecordWriter
from mp_crm.security.argon2_password_hasher import Argon2PasswordHasher
from mp_crm.security.invitation_cipher import InvitationCipher


def _user_commands(  # noqa: PLR0913 - compose protected User writer
    uow: IUnitOfWork,
    registry: Registry,
    repository: RecordRepository,
    resources: ResourceStore,
    calculations: ICalculationRuntime,
    attachments: AttachmentBindings,
    editing: RecordEditGate,
    options: OptionRuntime,
    validation: FieldValidation,
) -> UserRecordCommands:
    writer = RecordWriter(
        uow,
        registry,
        repository,
        RecordWriteAccess(system_commands=frozenset({USER_ENTITY_KEY})),
        resources=resources,
        calculations=calculations,
        attachments=attachments,
        editing=editing,
        options=options,
        validation=validation,
    )
    return UserRecordCommands(writer)


def _accounts(  # noqa: PLR0913 - explicit account and scheduling ports
    reader: RecordReader,
    credentials: ICredentialRepository,
    commands: UserRecordCommands,
    lookup: IAccountLookup,
    preferences: IPreferenceRepository,
    notifications: TaskNotificationScheduler,
) -> IAccountRepository:
    return RecordAccounts(
        reader, commands.writer, credentials, lookup, preferences, notifications
    )


def _schema(
    database: Database,
    schemas: SchemaApplier,
    registry: Registry,
) -> IdentitySchema:
    return IdentitySchema(database.engine, schemas, registry)


def credential_repository(
    uow: SqlAlchemyUnitOfWork, registry: Registry, cache_proof: RuntimeCacheProof
) -> ICredentialRepository:
    return CredentialRepository(uow, registry, cache_proof=cache_proof)


def create_identity_provider() -> Provider:
    provider = Provider(scope=Scope.APP)
    provider.provide(credential_repository, provides=ICredentialRepository)
    provider.provide(InvitationRepository, provides=IInvitationRepository)
    provider.provide(_invitations, provides=Invitations)
    provider.provide(_invitation_cipher, provides=IInvitationCipher)
    provider.provide(_user_commands, provides=UserRecordCommands)
    provider.provide(_accounts, provides=IAccountRepository)
    provider.provide(AccountLookup, provides=IAccountLookup)
    provider.provide(Argon2PasswordHasher, provides=IPasswordHasher)
    provider.provide(BootstrapAdministrator)
    provider.provide(InitialSetupRepository, provides=IInitialSetupRepository)
    provider.provide(InitialSetup)
    provider.provide(UserAdministration)
    provider.provide(PasswordReset)
    provider.provide(UserReader)
    provider.provide(CredentialVerifier)
    provider.provide(ApiCredentialRepository, provides=IApiCredentialRepository)
    provider.provide(_virtual_identities, provides=VirtualIdentities)
    provider.provide(_schema, provides=IdentitySchema)
    return provider


def _virtual_identities(  # noqa: PLR0913 - compose protected User writer with existing IAM ports
    uow: IUnitOfWork,
    accounts: IAccountRepository,
    authorization: AdministrativeAuthorization,
    reader: RecordReader,
    commands: UserRecordCommands,
    keys: IApiCredentialRepository,
    policies: IAccessRepository,
    clock: IClock,
) -> VirtualIdentities:
    return VirtualIdentities(
        uow, accounts, authorization, reader, commands.writer, keys, policies, clock
    )


def _invitations(  # noqa: PLR0913 - Compose existing record commands with invite-private storage.
    uow: IUnitOfWork,
    accounts: IAccountRepository,
    authorization: AdministrativeAuthorization,
    reader: RecordReader,
    commands: UserRecordCommands,
    credentials: ICredentialRepository,
    passwords: IPasswordHasher,
    repository: IInvitationRepository,
    clock: IClock,
    metadata: IAccessRepository,
    cipher: IInvitationCipher,
) -> Invitations:
    return Invitations(
        uow,
        accounts,
        authorization,
        reader,
        commands.writer,
        credentials,
        passwords,
        repository,
        clock,
        metadata,
        cipher,
    )


def _invitation_cipher(settings: Settings) -> IInvitationCipher:
    return InvitationCipher(
        settings.file_storage_root / ".secrets" / "auth-invitations.key"
    )
