"""Restricted labels for participants proven by an already-readable record."""

from dataclasses import replace
from uuid import UUID

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.records.projection import RecordProjection
from mp_crm.records.reader import RecordReader
from mp_crm.records.selection import RecordSelection


async def participant_labels(
    authorization: RecordAuthorization,
    reader: RecordReader,
    source: RecordDecision,
    identities: tuple[UUID, ...],
) -> dict[UUID, dict[str, object]]:
    """Callers derive identities from the anchor's trusted author/history facts."""
    source.require("read")
    access = source.access_plan
    if access is None:
        raise AssertionError
    definition = access.objects["User"].definition
    users: RecordDecision | None = None
    try:
        users = (
            await authorization.resolve(source.actor_id, "User", reference=True)
            if source.actor_id is not None
            else None
        )
    except AccessDeniedError:
        users = None
    readable = users is not None and users.allows("read")
    result: dict[UUID, dict[str, object]] = {}
    ids = tuple(dict.fromkeys(identities))
    for start in range(0, len(ids), 100):
        group = ids[start : start + 100]
        image_ids: set[UUID] = set()
        if (
            users is not None
            and readable
            and any(field.key == "recordImage" for field in definition.fields)
            and users.field_readable("recordImage")
        ):
            visible = await reader.list(
                "User",
                100,
                0,
                selection=replace(users.selection("read"), record_ids=group),
                projection=RecordProjection(definition.id, frozenset()),
            )
            image_ids = {row.id for row in visible}
        field_ids = {definition.field("displayName").id} | {
            field.id
            for field in definition.fields
            if field.key == "accountType" or (field.key == "recordImage" and image_ids)
        }
        rows = await reader.list(
            "User",
            100,
            0,
            selection=RecordSelection(record_ids=group),
            projection=RecordProjection(definition.id, frozenset(field_ids)),
        )
        for row in rows:
            result[row.id] = {
                "id": str(row.id),
                "label": str(row.values.get("displayName") or row.id),
                "readable": readable,
                "image": row.values.get("recordImage") if row.id in image_ids else None,
                **(
                    {
                        "virtual": True,
                        "avatar": f"/api/iam/integrations/{row.id}/avatar.svg",
                    }
                    if row.values.get("accountType") in {"system", "integration"}
                    else {}
                ),
            }
    return result
