from collections.abc import AsyncGenerator

import httpx
from dishka import Provider, Scope

from mp_crm.core.collaboration.attachment_bindings import AttachmentBindings
from mp_crm.core.collaboration.attachments import RecordAttachments
from mp_crm.core.collaboration.conversations import RecordConversations
from mp_crm.core.collaboration.i_repository import ICollaborationRepository
from mp_crm.core.config import Settings
from mp_crm.files.i_storage import IBlobStorage
from mp_crm.files.storage import BlobStorage
from mp_crm.orm.collaboration.blob_cleanup import BlobCleanupRepository
from mp_crm.orm.collaboration.repository import CollaborationRepository
from mp_crm.workers.blob_cleanup import BlobCleanupWorker


async def blob_storage(settings: Settings) -> AsyncGenerator[IBlobStorage]:
    async with httpx.AsyncClient(timeout=30, follow_redirects=False) as client:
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
