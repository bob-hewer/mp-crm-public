"""Publish import-created fields together through the ordinary configuration service."""

from typing import cast
from uuid import UUID

from mp_crm.core.configuration.administration import ConfigurationAdministration
from mp_crm.records.errors import fail_conflict, fail_localized_value, fail_not_found

IMPORT_FIELD_TYPES = frozenset(
    {
        "short_text",
        "long_text",
        "integer",
        "decimal",
        "boolean",
        "date",
        "datetime",
        "duration",
        "url",
        "email",
        "phone",
        "string_array",
    }
)


class ImportFields:
    def __init__(self, configuration: ConfigurationAdministration) -> None:
        self._configuration = configuration

    async def ensure(
        self,
        actor_id: UUID,
        object_key: str,
        fields: dict[str, tuple[str, str]],
        title_locale: str,
        *,
        preview: bool = False,
    ) -> None:
        if not fields:
            return
        snapshot = await self._configuration.export(actor_id)
        bundle = cast("dict[str, object]", snapshot["bundle"])
        entities = cast("list[dict[str, object]]", bundle["entities"])
        entity = next((item for item in entities if item["key"] == object_key), None)
        if entity is None:
            fail_not_found("Объект импорта не найден")
        definitions = cast("dict[str, object]", entity["fields"])
        translations = cast("dict[str, dict[str, object]]", bundle["translations"])
        locale = translations.setdefault(title_locale, {"common": {}, "entities": {}})
        labels = cast("dict[str, dict[str, object]]", locale["entities"])
        names = cast(
            "dict[str, str]", labels.setdefault(object_key, {"fields": {}})["fields"]
        )
        for key, (label, kind) in fields.items():
            if key in definitions:
                fail_conflict(f"Поле {key} уже существует")
            if kind not in IMPORT_FIELD_TYPES or not label.strip():
                fail_localized_value(
                    "importErrorFieldDefinition", "Invalid import field definition", key
                )
            definitions[key] = {"type": kind}
            names[key] = label
        added = frozenset((object_key, key) for key in fields)
        plan = await self._configuration.preview(actor_id, bundle, added_fields=added)
        if preview:
            return
        await self._configuration.publish(
            actor_id,
            bundle,
            added_fields=added,
            expected_revision=str(snapshot["revision"]),
            expected_source_digest=str(plan["sourceDigest"]),
        )
