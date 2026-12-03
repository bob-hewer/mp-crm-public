"""Record contribution contracts, shared by API and persistence adapters."""

from dataclasses import dataclass
from datetime import datetime
from uuid import UUID


@dataclass(frozen=True, slots=True)
class Attachment:
    id: UUID
    object_id: UUID
    record_id: UUID | None
    field_key: str | None
    author_id: UUID
    created_at: datetime
    filename: str
    size: int
    checksum: str
    backend: str
    blob_key: str

    def public(self) -> dict[str, object]:
        return {
            "id": str(self.id),
            "filename": self.filename,
            "size": self.size,
            "createdAt": self.created_at.isoformat(),
            "authorId": str(self.author_id),
            "fieldKey": self.field_key,
        }


@dataclass(frozen=True, slots=True)
class Comment:
    id: UUID
    object_id: UUID
    record_id: UUID
    author_id: UUID
    created_at: datetime
    body: dict[str, object]
    reply_to: UUID | None
    attachments: tuple[UUID, ...]

    def public(self) -> dict[str, object]:
        return {
            "id": str(self.id),
            "authorId": str(self.author_id),
            "createdAt": self.created_at.isoformat(),
            "body": self.body,
            "replyTo": str(self.reply_to) if self.reply_to else None,
            "attachments": [str(item) for item in self.attachments],
        }


@dataclass(frozen=True, slots=True)
class FeedFilter:
    cursor: int | None = None
    author_id: UUID | None = None
    since: datetime | None = None
    until: datetime | None = None
    field: str | None = None
    event_type: str | None = None


@dataclass(frozen=True, slots=True)
class FeedEntry:
    sequence: int
    created_at: datetime
    author_id: UUID | None
    event_type: str
    changes: dict[str, object]
