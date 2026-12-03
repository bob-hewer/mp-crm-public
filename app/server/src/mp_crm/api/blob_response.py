"""Spool privately, recheck access, then stream without retaining whole bytes."""

import base64
import json
from collections.abc import AsyncGenerator, Awaitable, Callable
from urllib.parse import quote

from starlette.responses import Response, StreamingResponse
from starlette.types import Receive, Scope, Send

from mp_crm.core.collaboration.models import Attachment
from mp_crm.files.i_storage import IBlobStorage, StorageError
from mp_crm.files.streams import BlobSpool, blob_spool, file_io


class BlobResponse(Response):
    def __init__(
        self,
        item: Attachment,
        storage: IBlobStorage,
        authorize: Callable[[], Awaitable[Attachment]],
        *,
        json_content: bool = False,
    ) -> None:
        super().__init__()
        self._item, self._storage, self._authorize = item, storage, authorize
        self._json = json_content

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        item = self._item
        async with blob_spool() as spool:
            await spool.fill(
                self._storage.stream(item.backend, item.blob_key), item.size
            )
            if spool.size != item.size or spool.checksum != item.checksum:
                raise StorageError
            await self._authorize()
            if self._json:
                await StreamingResponse(
                    self._encoded(spool), media_type="application/json"
                )(scope, receive, send)
                return
            response = StreamingResponse(
                spool.chunks(),
                media_type="application/octet-stream",
                headers={
                    "Content-Length": str(item.size),
                    "Content-Disposition": "attachment; filename*=UTF-8''"
                    + quote(item.filename, safe=""),
                },
            )
            await response(scope, receive, send)

    async def _encoded(self, spool: BlobSpool) -> AsyncGenerator[bytes]:
        yield json.dumps(self._item.public())[:-1].encode() + b',"content":"'
        remainder = b""
        async for chunk in spool.chunks():
            data = remainder + chunk
            end = len(data) - len(data) % 3
            block, remainder = data[:end], data[end:]
            yield await file_io(lambda value=block: base64.b64encode(value))
        if remainder:
            yield base64.b64encode(remainder)
        yield b'"}'
