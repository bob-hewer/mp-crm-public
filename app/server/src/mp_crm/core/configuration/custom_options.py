"""Authorized shared enum-option authoring through the atomic configuration path."""

from __future__ import annotations

from typing import TYPE_CHECKING, cast
from uuid import uuid4

from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.model_revision import require_model_revision
from mp_crm.core.configuration.bundle import ConfigurationBundle
from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.records.errors import fail_value

if TYPE_CHECKING:
    from uuid import UUID

    from mp_crm.core.access.authorization import RecordAuthorization
    from mp_crm.core.configuration.i_repository import IConfigurationRepository
    from mp_crm.core.configuration.i_source_archive import ISourceArchive
    from mp_crm.core.contracts import IUnitOfWork

MAX_OPTION_LABEL_LENGTH = 120
MAX_OPTIONS = 500
DEFAULT_OPTION_COLOR = "#607d8b"


def _option_view(raw: object) -> dict[str, str]:
    """Project either supported source representation without rewriting it."""
    if isinstance(raw, str):
        return {"key": raw, "label": raw, "color": DEFAULT_OPTION_COLOR}
    return cast("dict[str, str]", raw)


class CustomOptionCommands:
    def __init__(
        self,
        uow: IUnitOfWork,
        authorization: RecordAuthorization,
        repository: IConfigurationRepository,
        sources: ISourceArchive,
    ) -> None:
        self._uow = uow
        self._authorization = authorization
        self._repository = repository
        self._sources = sources

    async def append(
        self,
        actor_id: UUID,
        object_key: str,
        field_key: str,
        model_revision: str,
        label: str,
    ) -> dict[str, str]:
        """Return an existing case-insensitive option or atomically append one."""

        async def operation() -> dict[str, str]:
            decision = await self._authorization.resolve(actor_id, object_key)
            require_model_revision(decision, model_revision)
            field = decision.definition.field(field_key)
            source_binding = field.config.get("optionSource")
            if not decision.field_readable(field_key) or not (
                decision.field_writable(field_key, "create")
                or decision.field_writable(field_key, "update")
            ):
                raise AccessDeniedError
            if (
                field.type not in {"enum", "multi_enum"}
                or field.archived
                or field.computed
                or field.effective_editability == "read_only"
                or field.config.get("allowCustomOptions") is not True
                or (
                    is_string_object(source_binding)
                    and source_binding.get("kind") == "catalog"
                )
            ):
                fail_value("Adding custom options is disabled for this field")
            normalized_label = label.strip()
            if not 1 <= len(normalized_label) <= MAX_OPTION_LABEL_LENGTH:
                fail_value("Option label must contain 1 to 120 characters")
            current = await self._repository.export()
            document = current.payload()
            entities = cast("list[dict[str, object]]", document["entities"])
            entity = next(item for item in entities if item["key"] == object_key)
            fields = cast("dict[str, dict[str, object]]", entity["fields"])
            source = fields[field_key]
            config = cast("dict[str, object]", source["config"])
            options = cast("list[object]", config["options"])
            existing = next(
                (
                    _option_view(item)
                    for item in options
                    if _option_view(item)["label"].casefold()
                    == normalized_label.casefold()
                ),
                None,
            )
            if existing is not None:
                return existing
            if len(options) >= MAX_OPTIONS:
                fail_value("A field supports at most 500 options")
            option = {
                "key": "custom_" + uuid4().hex,
                "label": normalized_label,
                "color": "#64748b",
            }
            config["options"] = [*options, option]
            bundle = ConfigurationBundle.parse(document)
            await self._repository.preview(bundle, frozenset())
            await self._sources.prepare(current, bundle)
            self._repository.finalize_files_after_commit(self._sources, bundle)
            await self._repository.activate(
                bundle, current.digest, actor_id, frozenset()
            )
            return option

        return await self._uow.execute(operation)
