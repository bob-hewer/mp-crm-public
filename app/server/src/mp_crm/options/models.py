"""Portable option resources. Record values reference immutable item keys."""

from typing import Literal, Self
from uuid import UUID, uuid5

from pydantic import BaseModel, ConfigDict, Field, model_validator

from mp_crm.records.errors import fail_definition

MAX_CATALOGS = 100
MAX_OPTIONS = 500
OPTION_KEY = r"^[a-z][a-z0-9_]{0,62}$"
PIPELINE_CATALOG_NAMESPACE = UUID("958f83c6-32de-56ec-bc02-e00d7efa42ee")


class OptionModel(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, populate_by_name=True)


class CatalogOwner(OptionModel):
    kind: Literal["pipeline"]
    object_key: str = Field(alias="objectKey", pattern=r"^[A-Z][A-Za-z0-9]{0,62}$")
    status_field: str = Field(alias="statusField", pattern=r"^[a-z][A-Za-z0-9]{0,62}$")


class CatalogItem(OptionModel):
    id: UUID
    key: str = Field(pattern=OPTION_KEY)
    label: str = Field(min_length=1, max_length=120)
    order: int = Field(default=0, ge=-1_000_000, le=1_000_000, strict=True)
    active: bool = Field(default=True, strict=True)
    color: str = Field(default="#607d8b", pattern=r"^#[a-fA-F0-9]{6}$")
    icon: str | None = Field(default=None, pattern=r"^[a-z][a-z0-9-]{0,62}$")
    description: str | None = Field(default=None, max_length=1000)

    @model_validator(mode="after")
    def presentation(self) -> Self:
        if not self.label.strip():
            fail_definition("Option labels cannot be blank")
        return self


class Catalog(OptionModel):
    id: UUID
    key: str = Field(pattern=OPTION_KEY)
    label: str = Field(min_length=1, max_length=120)
    active: bool = Field(default=True, strict=True)
    owner: CatalogOwner | None = None
    items: tuple[CatalogItem, ...] = Field(max_length=MAX_OPTIONS)

    @model_validator(mode="after")
    def identities(self) -> Self:
        if not self.label.strip():
            fail_definition("Catalog labels cannot be blank")
        if len({item.id for item in self.items}) != len(self.items) or len(
            {item.key for item in self.items}
        ) != len(self.items):
            fail_definition("Catalog item identities and keys must be unique")
        return self


def managed_catalog_identity(object_key: str, status_field: str) -> UUID:
    return uuid5(PIPELINE_CATALOG_NAMESPACE, f"{object_key}:{status_field}")


def managed_item_identity(catalog_id: UUID, key: str) -> UUID:
    return uuid5(catalog_id, key)
