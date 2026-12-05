"""Record contribution contracts, shared by API and persistence adapters."""

from dataclasses import dataclass
from datetime import datetime
from uuid import UUID

from mp_crm.fields.rich_text import document, has_text
from mp_crm.records.errors import fail_value

MAX_COMMENT_CHARS = 20_000
MAX_COMMENT_FILES = 20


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


def validate_comment_content(
    raw: object, attachments: tuple[UUID, ...]
) -> dict[str, object]:
    body = document(raw)
    if (
        len(str(body)) > MAX_COMMENT_CHARS
        or len(attachments) > MAX_COMMENT_FILES
        or len(set(attachments)) != len(attachments)
    ):
        fail_value("Comment exceeds its size limit")
    if not attachments and not has_text(body):
        fail_value("Comment cannot be empty")

    return body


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
