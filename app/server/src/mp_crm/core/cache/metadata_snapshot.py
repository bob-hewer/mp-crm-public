"""Inactive wire copies of applied authoring snapshots and their stored IDs."""

import json
from dataclasses import replace
from typing import Annotated, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator

from mp_crm.core.cache.applied_domain import AppliedDomain, applied_domain
from mp_crm.core.cache.key import CacheKey
from mp_crm.options.models import Catalog
from mp_crm.options.sources import catalogs_from_definitions
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import DefinitionError, ValueValidationError
from mp_crm.records.models import AppliedPublicationStamp, ObjectDefinition


class AppliedFieldSnapshot(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)
    key: str
    id: UUID


class AppliedObjectSnapshot(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)
    key: str
    id: UUID
    snapshot: str
    fields: tuple[AppliedFieldSnapshot, ...]


class MetadataWireSnapshot(BaseModel):
    """Raw wire DTO, not a Registry, compiled catalogue or authorized response."""

    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)
    format_version: Literal[3]
    kind: Literal["applied-metadata"]
    resource: str
    publication_format_version: Literal[1]
    publication_generation: Annotated[int, Field(gt=0)]
    source_revision: str
    identity_revision: str
    objects: tuple[AppliedObjectSnapshot, ...]
    catalogs: tuple[Catalog, ...]

    @field_validator(
        "format_version",
        "publication_format_version",
        "publication_generation",
        mode="before",
    )
    @classmethod
    def _integer_version(cls, value: object) -> object:
        if type(value) is not int:
            message = "Cache wire format version must be an integer"
            raise ValueError(message)
        return value


def metadata_snapshot_key(resource: str, stamp: AppliedPublicationStamp) -> CacheKey:
    if not resource:
        message = (
            "Metadata cache address requires an authoritative resource and revision"
        )
        raise ValueError(message)
    revision = json.dumps(
        (
            3,
            stamp.format_version,
            stamp.generation,
            stamp.source_revision,
            stamp.identity_revision,
        ),
        separators=(",", ":"),
    )
    return CacheKey("metadata-configuration", resource, revision)


def encode_metadata_snapshot(
    resource: str, stamp: AppliedPublicationStamp, domain: AppliedDomain
) -> bytes:
    metadata_snapshot_key(resource, stamp)
    current = applied_domain(domain.definitions)
    if (
        current.source_revision != domain.source_revision
        or current.identity_revision != domain.identity_revision
        or current.source_revision != stamp.source_revision
        or current.identity_revision != stamp.identity_revision
    ):
        message = "Metadata producer domain does not match the publication stamp"
        raise ValueError(message)
    snapshot = MetadataWireSnapshot(
        format_version=3,
        kind="applied-metadata",
        resource=resource,
        publication_format_version=stamp.format_version,
        publication_generation=stamp.generation,
        source_revision=domain.source_revision,
        identity_revision=domain.identity_revision,
        catalogs=catalogs_from_definitions(current.definitions),
        objects=tuple(
            AppliedObjectSnapshot(
                key=item.key,
                id=item.id,
                snapshot=item.snapshot,
                fields=tuple(
                    AppliedFieldSnapshot(key=field.key, id=field.id)
                    for field in sorted(item.fields, key=lambda field: field.key)
                ),
            )
            for item in current.definitions
        ),
    )
    return snapshot.model_dump_json().encode("utf-8")


def _restored_domain(snapshot: MetadataWireSnapshot) -> AppliedDomain | None:
    candidates: list[ObjectDefinition] = []
    for item in snapshot.objects:
        definition = parse_definition(
            json.loads(item.snapshot), option_catalogs=snapshot.catalogs
        )
        identities = {field.key: field.id for field in item.fields}
        if (
            item.key != definition.key
            or len(identities) != len(item.fields)
            or set(identities) != {field.key for field in definition.fields}
        ):
            return None
        candidates.append(
            replace(
                definition,
                id=item.id,
                fields=tuple(
                    replace(field, id=identities[field.key])
                    for field in definition.fields
                ),
            )
        )
    return applied_domain(candidates)


def decode_metadata_snapshot(
    payload: bytes | None,
    resource: str,
    stamp: AppliedPublicationStamp,
) -> AppliedDomain | None:
    """Validate bytes against a current authoritative proof; never load/apply it."""
    metadata_snapshot_key(resource, stamp)
    if payload is None:
        return None
    try:
        snapshot = MetadataWireSnapshot.model_validate_json(payload)
    except ValidationError:
        return None
    if (
        snapshot.resource != resource
        or snapshot.publication_format_version != stamp.format_version
        or snapshot.publication_generation != stamp.generation
        or snapshot.source_revision != stamp.source_revision
        or snapshot.identity_revision != stamp.identity_revision
    ):
        return None
    try:
        domain = _restored_domain(snapshot)
    except (DefinitionError, ValueValidationError, ValueError, UnicodeError):
        return None
    if domain is None or (
        domain.source_revision != stamp.source_revision
        or domain.identity_revision != stamp.identity_revision
    ):
        return None
    return domain
