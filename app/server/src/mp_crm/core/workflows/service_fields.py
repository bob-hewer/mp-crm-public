"""Publish a typed workflow field through revisioned configuration."""

from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field

from mp_crm.core.configuration.administration import ConfigurationAdministration
from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.records.errors import fail_conflict, fail_not_found


class ServiceFieldCreation(BaseModel):
    model_config = ConfigDict(extra="forbid")
    object_key: str = Field(alias="objectKey")
    key: str = Field(pattern=r"^[a-z][A-Za-z0-9]{0,62}$")
    type: Literal[
        "short_text",
        "long_text",
        "integer",
        "decimal",
        "boolean",
        "date",
        "datetime",
        "duration",
    ]
    publish_external: bool = Field(default=False, alias="publishExternal")


async def publish_service_field(
    service: ConfigurationAdministration, actor: UUID, creation: ServiceFieldCreation
) -> dict[str, object]:
    snapshot = await service.export(actor)
    bundle = snapshot["bundle"]
    if not is_string_object(bundle) or not is_object_array(
        entities := bundle.get("entities")
    ):
        fail_not_found("Configuration objects are unavailable")
    entity = next(
        (
            item
            for item in entities
            if is_string_object(item) and item.get("key") == creation.object_key
        ),
        None,
    )
    if not is_string_object(entity) or not is_string_object(
        fields := entity.get("fields")
    ):
        fail_not_found("Configuration object was not found")
    if creation.key in fields:
        fail_conflict("A field with this key already exists")
    fields[creation.key] = {
        "type": creation.type,
        "hidden": True,
        "workflowService": {"publishExternal": creation.publish_external},
        "presentation": dict.fromkeys(
            (
                "create",
                "detail",
                "compact",
                "list",
                "layoutEditor",
                "copyable",
                "inlineEditable",
            ),
            False,
        ),
        "query": {"filter": False, "sort": False, "search": False},
    }
    added_fields = frozenset({(creation.object_key, creation.key)})
    plan = await service.preview(actor, bundle, added_fields=added_fields)
    await service.publish(
        actor,
        bundle,
        added_fields=added_fields,
        expected_revision=str(snapshot["revision"]),
        expected_source_digest=str(plan["sourceDigest"]),
    )
    return {"field": creation.key}
