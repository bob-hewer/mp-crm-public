"""Migrate committed configuration to editable resource files."""

import json
import os
from collections.abc import Sequence
from pathlib import Path
from tempfile import TemporaryDirectory

from mp_crm.core.configuration.bundle import FORMAT_VERSION, ConfigurationBundle
from mp_crm.core.configuration.errors import ConfigurationInvalidError
from mp_crm.core.configuration.resource_documents import (
    bundle_from_files,
    editable_files,
    merge_resource_files,
    payload_files,
    payload_from_files,
    resource_files,
)
from mp_crm.records.models import ObjectDefinition
from mp_crm.resources.metadata_file_io import (
    encode_resource,
    read_bytes,
    resource_limit,
)
from mp_crm.resources.source_repair import (
    ordinary_directory,
    parse_source,
)
from mp_crm.resources.translation_files import collect_translations, split_translations

__all__ = ["migrate_resource_tree", "payload_from_files", "resource_files"]


def read_resource_files(root: Path, defaults: dict[Path, object]) -> dict[Path, object]:
    root = ordinary_directory(root)
    files: dict[Path, object] = {}
    for directory, folders, names in root.walk(on_error=_raise_walk_error):
        for folder in folders:
            ordinary_directory(directory / folder)
        for name in names:
            if not name.endswith(".json"):
                continue
            path = directory / name
            relative = path.relative_to(root)
            raw = read_bytes(path, resource=relative)
            if raw is None:
                raise FileNotFoundError(path)
            value = parse_source(raw, limit=resource_limit(relative))
            files[relative] = value
    return merge_resource_files(collect_translations(files), defaults)


def _raise_walk_error(error: OSError) -> None:
    raise error


def factory_payload(factory: Sequence[ObjectDefinition]) -> dict[str, object]:
    return {
        "formatVersion": FORMAT_VERSION,
        "preferences": {},
        "entities": [json.loads(item.snapshot) for item in factory],
        "layouts": [],
        "navigation": None,
        "translations": {},
        "catalogs": [],
        "pipelines": [],
        "workflows": [],
        "workflowActions": [],
    }


def migrate_resource_tree(
    root: Path,
    applied: ConfigurationBundle,
    factory: Sequence[ObjectDefinition],
) -> bool:
    """Publish a complete first tree by rename. Existing trees belong to the editor."""
    root = ordinary_directory(root)
    target = root / "metadata"
    if target.exists() or target.is_symlink():
        ordinary_directory(target)
        return False
    defaults = payload_files(factory_payload(factory))
    with TemporaryDirectory(dir=root, prefix=".metadata-migration-") as work:
        staging = Path(work) / "metadata"
        staging.mkdir()
        for relative, content in split_translations(
            editable_files(resource_files(applied), defaults)
        ).items():
            path = staging / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            data = encode_resource(relative, content)
            with path.open("xb") as handle:
                handle.write(data)
                handle.flush()
                os.fsync(handle.fileno())
        if (
            bundle_from_files(read_resource_files(staging, defaults)).digest
            != applied.digest
        ):
            message = "Migrated files do not reproduce the applied configuration"
            raise ConfigurationInvalidError(message)
        if os.name != "nt":
            for folder, _, _ in staging.walk(top_down=False):
                descriptor = os.open(folder, os.O_RDONLY | os.O_DIRECTORY)
                try:
                    os.fsync(descriptor)
                finally:
                    os.close(descriptor)
        staging.rename(target)
    return True
