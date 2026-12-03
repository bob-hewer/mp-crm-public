from collections.abc import Mapping
from uuid import UUID

from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.collaboration.i_repository import ICollaborationRepository
from mp_crm.core.contracts.value_shapes import is_object_tuple
from mp_crm.fields.image import image_files
from mp_crm.records.codec import decode
from mp_crm.records.models import ObjectDefinition


class AttachmentBindings:
    def __init__(self, repository: ICollaborationRepository) -> None:
        self._repository = repository

    async def bind(
        self,
        actor: UUID | None,
        definition: ObjectDefinition,
        record_id: UUID,
        values: Mapping[str, object],
    ) -> None:
        for field in definition.fields:
            if field.type not in {"attachments", "image"} or field.key not in values:
                continue
            raw = values[field.key]
            decoded = decode(field, list(raw) if is_object_tuple(raw) else raw)
            if decoded is None:
                continue
            if field.type == "image" and isinstance(decoded, dict):
                decoded = image_files(decoded)
            if not isinstance(decoded, tuple):
                raise AccessDeniedError
            for identity in decoded:
                item = await self._repository.attachment(UUID(identity), lock=True)
                if (
                    item is None
                    or item.object_id != definition.id
                    or item.field_key != field.key
                    or item.record_id not in {None, record_id}
                    or (item.record_id is None and item.author_id != actor)
                ):
                    raise AccessDeniedError
                if item.record_id is None:
                    await self._repository.bind_attachment(item.id, record_id)
