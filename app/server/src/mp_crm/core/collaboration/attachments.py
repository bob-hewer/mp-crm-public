import asyncio
import hashlib
from datetime import UTC, datetime
from uuid import UUID, uuid4

from mp_crm.core.access.administration import permits
from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.record_scope import RecordScope
from mp_crm.core.collaboration.i_repository import ICollaborationRepository
from mp_crm.core.collaboration.models import Attachment
from mp_crm.core.config import Settings
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.i_change_recorder import IChangeRecorder
from mp_crm.files.i_storage import IBlobStorage
from mp_crm.records.errors import fail_value

PAGE_SIZE = 50
MAX_FILENAME = 255
CONTROL_CHAR_LIMIT = 32
MAX_OFFSET = 100_000


class RecordAttachments:
    def __init__(  # noqa: PLR0913 - Explicit storage dependencies and upload metadata.
        self,
        uow: IUnitOfWork,
        authorization: RecordAuthorization,
        scope: RecordScope,
        repository: ICollaborationRepository,
        storage: IBlobStorage,
        settings: Settings,
        recorder: IChangeRecorder,
    ) -> None:
        self._uow, self._authorization, self._scope = uow, authorization, scope
        self._repository, self._storage, self._settings = repository, storage, settings
        self._recorder = recorder

    async def _upload_access(
        self, actor: UUID, key: str, record_id: UUID | None, field_key: str | None
    ) -> RecordDecision:
        if key == "User":
            decision = await self._authorization.resolve(
                actor,
                key,
                reference=True,
                self_profile=actor == record_id,
            )
            if (
                field_key != "recordImage"
                or record_id is None
                or not (
                    actor == record_id
                    or decision.administrator
                    or permits(decision.policy, "users", "update")
                )
                or decision.definition.field(field_key).type != "image"
                or (actor != record_id and not decision.field_readable(field_key))
            ):
                raise AccessDeniedError
            if actor != record_id:
                await self._scope.require(decision, record_id, "read")
            return decision
        decision = await self._authorization.resolve(actor, key)
        action = "create" if record_id is None else "update"
        if field_key is not None:
            field = decision.definition.field(field_key)
            if field.type not in {
                "attachments",
                "image",
            } or not decision.field_writable(field_key, action):
                raise AccessDeniedError
            if record_id is not None:
                await self._scope.require(decision, record_id, action)
            else:
                decision.require(action)
        else:
            if record_id is None:
                raise AccessDeniedError
            await self._scope.require(decision, record_id, "attach")
        return decision

    async def prepare(  # noqa: PLR0913 - Explicit storage dependencies and upload metadata.
        self,
        actor: UUID,
        key: str,
        record_id: UUID | None,
        field_key: str | None,
        filename: str,
        content: bytes,
    ) -> Attachment:
        checksum = await asyncio.to_thread(lambda: hashlib.sha256(content).hexdigest())
        return await self.prepare_metadata(
            actor, key, record_id, field_key, filename, len(content), checksum
        )

    async def authorize_upload(
        self, actor: UUID, key: str, record_id: UUID | None, field_key: str | None
    ) -> None:
        await self._uow.execute(
            lambda: self._upload_access(actor, key, record_id, field_key), read=True
        )

    async def prepare_metadata(  # noqa: PLR0913 - Authenticated metadata and measured stream digest.
        self,
        actor: UUID,
        key: str,
        record_id: UUID | None,
        field_key: str | None,
        filename: str,
        size: int,
        checksum: str,
    ) -> Attachment:
        if not size or size > self._settings.file_max_bytes:
            fail_value("File is empty or exceeds the upload size limit")
        if (
            not filename.strip()
            or len(filename) > MAX_FILENAME
            or any(ord(char) < CONTROL_CHAR_LIMIT for char in filename)
        ):
            fail_value("Invalid attachment filename")

        async def operation() -> Attachment:
            decision = await self._upload_access(actor, key, record_id, field_key)
            identity = uuid4()
            value = Attachment(
                identity,
                decision.definition.id,
                record_id,
                field_key,
                actor,
                datetime.now(UTC),
                filename,
                size,
                checksum,
                self._storage.backend,
                f"{identity.hex[:2]}/{identity.hex}",
            )
            await self._repository.reserve_upload(value)
            return value

        return await self._uow.execute(operation)

    async def persist(
        self, actor: UUID, key: str, value: Attachment
    ) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            decision = await self._upload_access(
                actor, key, value.record_id, value.field_key
            )
            if actor != value.author_id or decision.definition.id != value.object_id:
                raise AccessDeniedError
            await self._repository.save_attachment(value)
            self._recorder.action(
                "record.attachment",
                key,
                value.record_id,
                {"attachmentId": str(value.id), "fieldKey": value.field_key},
            )
            return value.public()

        return await self._uow.execute(operation)

    async def page(
        self, actor: UUID, key: str, record_id: UUID, offset: int
    ) -> dict[str, object]:
        if not 0 <= offset <= MAX_OFFSET:
            fail_value("Invalid attachments offset")

        async def operation() -> dict[str, object]:
            decision = await self._authorization.resolve(actor, key)
            await self._scope.require(decision, record_id, "read")
            rows = await self._repository.attachments(
                decision.definition.id, record_id, offset
            )
            visible = [
                item.public()
                for item in rows[:PAGE_SIZE]
                if self._readable(decision, item)
            ]
            return {
                "items": visible,
                "nextOffset": offset + PAGE_SIZE if len(rows) > PAGE_SIZE else None,
            }

        return await self._uow.execute(operation, read=True)

    async def count(self, actor: UUID, key: str, record_id: UUID) -> dict[str, int]:
        async def operation() -> dict[str, int]:
            decision = await self._authorization.resolve(actor, key)
            await self._scope.require(decision, record_id, "read")
            readable = tuple(
                field.key
                for field in decision.definition.fields
                if decision.field_readable(field.key)
            )
            return {
                "total": await self._repository.attachment_count(
                    decision.definition.id, record_id, readable
                )
            }

        return await self._uow.execute(operation, read=True)

    @staticmethod
    def _readable(decision: RecordDecision, item: Attachment) -> bool:
        return item.field_key is None or any(
            field.key == item.field_key and decision.field_readable(field.key)
            for field in decision.definition.fields
        )

    async def get(self, actor: UUID, key: str, identity: UUID) -> Attachment:
        async def operation() -> Attachment:
            item = await self._repository.attachment(identity)
            decision = await self._authorization.resolve(
                actor,
                key,
                reference=key == "User",
                self_profile=(
                    key == "User"
                    and item is not None
                    and (
                        item.record_id == actor
                        or (item.record_id is None and item.author_id == actor)
                    )
                ),
            )
            if (
                item is None
                or item.object_id != decision.definition.id
                or not self._readable(decision, item)
                or (key == "User" and item.field_key != "recordImage")
            ):
                raise AccessDeniedError
            if item.record_id is not None and not (
                key == "User" and item.record_id == actor
            ):
                await self._scope.require(decision, item.record_id, "read")
            elif item.record_id is None and item.author_id != actor:
                raise AccessDeniedError
            return item

        return await self._uow.execute(operation, read=True)
