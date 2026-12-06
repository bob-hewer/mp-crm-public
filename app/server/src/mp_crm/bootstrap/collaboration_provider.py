from collections.abc import AsyncGenerator
from contextlib import AsyncExitStack

from dishka import Provider, Scope

from mp_crm.core.collaboration.attachment_bindings import AttachmentBindings
from mp_crm.core.collaboration.attachments import RecordAttachments
from mp_crm.core.collaboration.conversations import RecordConversations
from mp_crm.core.collaboration.i_repository import ICollaborationRepository
from mp_crm.core.config import Settings
from mp_crm.files.i_storage import IBlobStorage, StorageError
from mp_crm.files.storage import BlobStorage, open_s3_client
from mp_crm.orm.collaboration.blob_cleanup import BlobCleanupRepository
from mp_crm.orm.collaboration.repository import CollaborationRepository
from mp_crm.workers.blob_cleanup import BlobCleanupWorker


async def blob_storage(settings: Settings) -> AsyncGenerator[IBlobStorage]:
    if not settings.s3_bucket:
        yield BlobStorage(settings)
        return
    async with AsyncExitStack() as resources:
        try:
            client = await open_s3_client(settings, resources)
        except StorageError:
            # Previously stored local blobs are still available if S3 cannot start.
            client = None
        yield BlobStorage(settings, client)


def create_collaboration_provider() -> Provider:
    provider = Provider(scope=Scope.APP)
    provider.provide(CollaborationRepository, provides=ICollaborationRepository)
    provider.provide(blob_storage, provides=IBlobStorage)
    provider.provide(AttachmentBindings)
    provider.provide(RecordAttachments)
    provider.provide(RecordConversations)
    provider.provide(BlobCleanupRepository)
    provider.provide(BlobCleanupWorker)
    return provider
