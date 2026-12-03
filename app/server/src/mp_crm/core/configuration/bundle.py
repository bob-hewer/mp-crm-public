"""Portable full-source bundle. No record rows, credentials, or physical identifiers."""

from __future__ import annotations

import json
from copy import deepcopy
from dataclasses import dataclass
from typing import TYPE_CHECKING, cast

from mp_crm.core.configuration.errors import ConfigurationInvalidError
from mp_crm.core.configuration.json_source import canonical, digest, object_value
from mp_crm.core.configuration.pipeline_resources import (
    PipelineResource,
    parse_pipeline_resources,
    pipeline_payload,
)
from mp_crm.core.configuration.resource_validation import navigation, translations
from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.core.workflows.authored_resources import parse_workflow_resources
from mp_crm.options.sources import catalog_payload, parse_catalogs
from mp_crm.presentation.display_paths import LayoutDisplayPaths
from mp_crm.presentation.layouts import KINDS, parse_layout
from mp_crm.presentation.preference_scopes import validate_instance_preferences
from mp_crm.records.definitions import parse_definition
from mp_crm.records.field_catalogue import readable_fields
from mp_crm.records.polymorphic_inverses import (
    inverse_field_labels,
    with_inverse_labels,
    with_polymorphic_inverses,
)
from mp_crm.records.tag_membership import with_tag_memberships

if TYPE_CHECKING:
    from mp_crm.options.models import Catalog
    from mp_crm.records.models import ObjectDefinition

FORMAT_VERSION = 4
V1_KEYS = {"formatVersion", "entities", "layouts", "navigation", "translations"}
V2_KEYS = V1_KEYS | {"catalogs"}
V3_KEYS = V2_KEYS | {"pipelines"}
V4_REQUIRED = V3_KEYS | {"preferences"}
BUNDLE_KEYS = V4_REQUIRED | {"workflows", "workflowActions"}


def upgrade_bundle(value: object) -> dict[str, object]:
    """Upgrade older portable formats without guessing omitted owner configuration."""
    if not is_string_object(value):
        message = "Configuration bundle must be an object"
        raise ConfigurationInvalidError(message)
    version = value.get("formatVersion")
    if type(version) is not int or version not in {1, 2, 3, FORMAT_VERSION}:
        message = "Unsupported configuration format"
        raise ConfigurationInvalidError(message)
    keys = {1: V1_KEYS, 2: V2_KEYS, 3: V3_KEYS, FORMAT_VERSION: BUNDLE_KEYS}[version]
    required = V4_REQUIRED if version == FORMAT_VERSION else keys
    raw = deepcopy(object_value(value, keys, required))
    if version == 1:
        raw.update(catalogs=list[object]())
    if version in {1, 2}:
        raw["pipelines"] = []
    if version != FORMAT_VERSION:
        raw.update(formatVersion=FORMAT_VERSION, preferences={})
    raw.setdefault("workflows", [])
    raw.setdefault("workflowActions", [])
    return raw


def _complete_endpoints(
    definitions: tuple[ObjectDefinition, ...],
    raw: dict[str, object],
    *,
    installed: bool,
    previous: tuple[ObjectDefinition, ...],
) -> tuple[ObjectDefinition, ...]:
    if installed:
        return definitions
    completed = with_polymorphic_inverses(
        definitions, {item.key: item for item in previous}
    )
    raw["translations"] = with_inverse_labels(
        translations(
            raw["translations"],
            {item.key: {f.key for f in readable_fields(item)} for item in completed},
        ),
        inverse_field_labels(completed, definitions),
    )
    return completed


@dataclass(frozen=True, slots=True)
class ConfigurationBundle:
    source: str

    @property
    def digest(self) -> str:
        return digest(self.source)

    def payload(self) -> dict[str, object]:
        return cast("dict[str, object]", json.loads(self.source))

    @property
    def catalogs(self) -> tuple[Catalog, ...]:
        return parse_catalogs(self.payload()["catalogs"])

    @property
    def pipelines(self) -> tuple[PipelineResource, ...]:
        return parse_pipeline_resources(self.payload()["pipelines"])

    @property
    def definitions(self) -> tuple[ObjectDefinition, ...]:
        catalogs = self.catalogs
        return tuple(
            parse_definition(item, option_catalogs=catalogs)
            for item in cast("list[object]", self.payload()["entities"])
        )

    @classmethod
    def parse(
        cls,
        value: object,
        *,
        installed: bool = False,
        previous: tuple[ObjectDefinition, ...] = (),
    ) -> ConfigurationBundle:
        canonical(value, aggregate=True)
        raw = upgrade_bundle(value)
        catalogs = parse_catalogs(raw["catalogs"])
        pipelines = parse_pipeline_resources(raw["pipelines"])
        entities = raw["entities"]
        if not is_object_array(entities) or not entities:
            error_message = "Configuration requires at least one entity"
            raise ConfigurationInvalidError(error_message)
        parsed = with_tag_memberships(
            tuple(parse_definition(item, option_catalogs=catalogs) for item in entities)
        )
        parsed = _complete_endpoints(
            parsed, raw, installed=installed, previous=previous
        )
        if len({item.key for item in parsed}) != len(parsed):
            error_message = "Duplicate entity resource"
            raise ConfigurationInvalidError(error_message)
        by_key = {item.key: item for item in parsed}
        if any(item.object_key not in by_key for item in pipelines):
            error_message = "Pipeline resource requires its bundle object"
            raise ConfigurationInvalidError(error_message)
        keys = set(by_key)
        layouts = raw["layouts"]
        if not is_object_array(layouts):
            error_message = "Layout resources must be an array"
            raise ConfigurationInvalidError(error_message)
        paths = LayoutDisplayPaths(parsed)
        ordered_layouts: dict[tuple[str, str], dict[str, object]] = {}
        for item in layouts:
            if not is_string_object(item):
                error_message = "Layout must be an object"
                raise ConfigurationInvalidError(error_message)
            entity, kind = item.get("entity"), item.get("kind")
            if (
                not isinstance(entity, str)
                or entity not in keys
                or not isinstance(kind, str)
                or kind not in KINDS
            ):
                error_message = "Layout owner or kind is invalid"
                raise ConfigurationInvalidError(error_message)
            pair = (entity, kind)
            if pair in ordered_layouts:
                error_message = "Duplicate layout resource"
                raise ConfigurationInvalidError(error_message)
            ordered_layouts[pair] = parse_layout(
                item, by_key[entity], paths=paths
            ).payload()
        managed = {item.key for item in parsed if item.service_managed}
        menu = navigation(
            raw["navigation"],
            keys if installed else keys - managed,
            installed=installed,
        )
        if installed and menu is not None:
            menu = [entry for entry in menu if entry.get("objectKey") not in managed]
        document = {
            "formatVersion": FORMAT_VERSION,
            "preferences": validate_instance_preferences(raw["preferences"]),
            "workflows": parse_workflow_resources(raw["workflows"], actions=False),
            "workflowActions": parse_workflow_resources(
                raw["workflowActions"], actions=True
            ),
            "catalogs": catalog_payload(catalogs),
            "pipelines": pipeline_payload(pipelines),
            "entities": [
                json.loads(item.snapshot)
                for item in sorted(parsed, key=lambda item: item.key)
            ],
            "layouts": [ordered_layouts[key] for key in sorted(ordered_layouts)],
            "navigation": menu,
            "translations": translations(
                raw["translations"],
                {item.key: {f.key for f in readable_fields(item)} for item in parsed},
            ),
        }
        return cls(canonical(document, aggregate=True))
