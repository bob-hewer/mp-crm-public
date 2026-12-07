"""Pure dynamic-record contracts; no SQLAlchemy objects escape this module."""

from __future__ import annotations

import re
from dataclasses import dataclass
from dataclasses import field as dataclass_field
from typing import TYPE_CHECKING

from mp_crm.fields.catalogue import GENERATED_TYPES
from mp_crm.records.errors import fail_value

if TYPE_CHECKING:
    from datetime import date, datetime
    from decimal import Decimal
    from typing import Literal
    from uuid import UUID

    from mp_crm.calculations.specs import CalculationSpec
    from mp_crm.options.sources import OptionSourceSnapshot
    from mp_crm.relations.models import RelationSpec


type ScalarValue = (
    str
    | int
    | Decimal
    | bool
    | date
    | datetime
    | tuple[str, ...]
    | dict[str, object]
    | None
)


@dataclass(frozen=True, slots=True)
class AppliedPublicationStamp:
    """Authoritative full applied-domain proof supplied by its publication owner."""

    generation: int
    source_revision: str
    identity_revision: str
    format_version: Literal[1] = 1

    def __post_init__(self) -> None:
        if type(self.format_version) is not int or self.format_version != 1:
            message = "Applied publication stamp format must be integer 1"
            raise ValueError(message)
        if type(self.generation) is not int or self.generation < 1:
            message = "Applied publication generation must be a positive integer"
            raise ValueError(message)
        for revision in (self.source_revision, self.identity_revision):
            if type(revision) is not str or not re.fullmatch(r"[0-9a-f]{64}", revision):
                message = "Applied publication proofs must be full lowercase SHA256"
                raise ValueError(message)


@dataclass(frozen=True, slots=True)
class FieldDefinition:
    """A supported persisted field definition."""

    id: UUID
    key: str
    type: str
    required: bool
    has_default: bool
    default: object | None
    editability: str = "editable"
    config: dict[str, object] = dataclass_field(default_factory=dict[str, object])
    archived: bool = False
    storage: str = "column"
    calculation: CalculationSpec | None = None
    dependencies: tuple[tuple[str, str], ...] = ()
    dependency_objects: tuple[str, ...] = ()
    clock_dependent: bool = False
    result_type: str | None = None
    result_config: dict[str, object] = dataclass_field(
        default_factory=dict[str, object]
    )
    api_read: bool = True
    api_write: bool = True
    query_filter: bool = True
    query_sort: bool = True
    query_search: bool = False
    presentation_create: bool = True
    presentation_detail: bool = True
    presentation_compact: bool = True
    presentation_list: bool = True
    presentation_layout_editor: bool = True
    copyable: bool = True
    inline_editable: bool = True
    show_in_feed: bool = False
    rules: dict[str, object] = dataclass_field(default_factory=dict[str, object])
    hidden: bool = False
    service_external: bool | None = None
    option_source: OptionSourceSnapshot | None = None

    @property
    def computed(self) -> bool:
        return self.calculation is not None and self.calculation.enabled

    @property
    def generated(self) -> bool:
        return self.type in GENERATED_TYPES

    @property
    def virtual(self) -> bool:
        return self.computed and self.storage == "virtual"

    @property
    def value_type(self) -> str:
        return self.result_type or self.type

    @property
    def effective_editability(self) -> str:
        return "read_only" if self.computed or self.generated else self.editability

    @property
    def potentially_editable(self) -> bool:
        return not (self.computed or self.generated) and (
            self.editability != "read_only" or "editable" in self.rules
        )


@dataclass(frozen=True, slots=True)
class IndexDefinition:
    """One declared scalar index, independent of persistence implementation."""

    key: str
    fields: tuple[str, ...]
    unique: bool = False
    method: Literal["btree", "gin_trgm"] = "btree"


@dataclass(frozen=True, slots=True)
class ObjectDefinition:
    """An applied object definition and its immutable identity."""

    id: UUID
    key: str
    title_field: str
    fields: tuple[FieldDefinition, ...]
    snapshot: str
    persistence: str = "physical"
    indexes: tuple[IndexDefinition, ...] = ()

    relations: tuple[RelationSpec, ...] = ()
    owner_field: str | None = None
    group_field: str | None = None
    archived: bool = False

    service_managed: bool = False
    feed_enabled: bool = False

    def field(self, key: str) -> FieldDefinition:
        """Find one field by its stable authoring key."""
        for field in self.fields:
            if field.key == key:
                return field
        fail_value(f"Unknown field '{key}' for object '{self.key}'")
        raise AssertionError


@dataclass(frozen=True, slots=True)
class RecordResult:
    """Public value representation returned by record commands and queries."""

    object_key: str
    id: UUID
    version: int
    created_at: datetime
    updated_at: datetime
    deleted_at: datetime | None
    values: dict[str, ScalarValue]
    model_revision: str = ""
    created_by: UUID | None = None
    updated_by: UUID | None = None
    reference_label: str | None = None
    reference_readable: bool = True
    administrative_permissions: tuple[str, ...] = ()
    reference_presentation: ReferencePresentation | None = None
    relation_previews: dict[str, RelationPreview | None] | None = None
    pending_calculations: tuple[str, ...] = ()
    external_service_fields: tuple[str, ...] = ()
    subtask_counts: SubtaskCounts | None = None
    hidden_envelope_fields: tuple[str, ...] = ()
    # A new preview uses a synthetic root for storage reads.
    draft_record_id: UUID | None = None
    expression_numbers: dict[str, str | None] = dataclass_field(
        default_factory=dict[str, str | None]
    )
    expression_copies: dict[str, dict[str, str]] = dataclass_field(
        default_factory=dict[str, dict[str, str]]
    )


@dataclass(frozen=True, slots=True)
class SubtaskCounts:
    total: int = 0
    completed: int = 0


@dataclass(frozen=True, slots=True)
class ReferencePresentation:
    open: Literal["record", "user"] | None
    has_image: bool
    color: str | None = None


@dataclass(frozen=True, slots=True)
class RelationPreview:
    """A versioned display prefix, independent of relation write authority."""

    items: tuple[RecordResult, ...]
    total: int
    complete: bool
    at_version: int
    policy_revision: int
    model_revision: str
    dependencies: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class RelatedRecordPage:
    """One anchor's bounded rows and total within a grouped relation read."""

    items: tuple[RecordResult, ...]
    total: int
