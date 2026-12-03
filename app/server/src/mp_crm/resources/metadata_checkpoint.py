"""Incremental, committed resource checkpoint fenced by a single durable digest."""

import json
import re
from pathlib import Path

from mp_crm.core.configuration.bundle import (
    FORMAT_VERSION,
    V1_KEYS,
    V2_KEYS,
    V3_KEYS,
    V4_REQUIRED,
    ConfigurationBundle,
)
from mp_crm.core.configuration.errors import ConfigurationUnavailableError
from mp_crm.core.configuration.json_source import canonical
from mp_crm.core.configuration.resource_documents import (
    payload_from_files,
    resource_files,
)
from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.resources.metadata_file_io import (
    encode_json,
    fingerprint,
    read_bytes,
    resource_path,
    write_bytes,
)
from mp_crm.resources.source_repair import ordinary_directory
from mp_crm.resources.translation_files import collect_translations, split_translations


def _document(path: Path) -> dict[str, object] | None:
    raw = read_bytes(path)
    if raw is None:
        return None
    try:
        value: object = json.loads(raw)
    except (ValueError, UnicodeError, RecursionError):
        raise ConfigurationUnavailableError from None
    if not is_string_object(value):
        raise ConfigurationUnavailableError
    return value


def _walk_error(exc: OSError) -> None:
    raise exc


class MetadataCheckpoint:
    def __init__(self, root: Path) -> None:
        self.directory = root / ".applied"
        self.pointer = root / ".applied.json"
        self.journal = root / ".publication.json"

    def marker(self) -> str | None:
        document = _document(self.pointer)
        if document is None:
            return None
        value = document.get("sourceDigest")
        if not isinstance(value, str) or not re.fullmatch(r"[a-f0-9]{64}", value):
            raise ConfigurationUnavailableError
        return value

    def _entries(self) -> dict[Path, object]:
        result: dict[Path, object] = {}
        root = ordinary_directory(self.directory)
        for directory, folders, names in root.walk(on_error=_walk_error):
            for folder in folders:
                ordinary_directory(directory / folder)
            for name in sorted(names):
                if name.endswith(".json"):
                    target = directory / name
                    result[target.relative_to(root)] = _document(target)
        return result

    def load(self) -> tuple[ConfigurationBundle, dict[str, str]]:
        revision = self.marker()
        if revision is None:
            raise ConfigurationUnavailableError
        entries = self._committed_entries(revision)
        model: dict[Path, object] = {}
        fingerprints: dict[str, str] = {}
        for path, entry in sorted(entries.items(), key=lambda item: item[0].as_posix()):
            if entry is None:
                continue
            if not is_string_object(entry):
                raise ConfigurationUnavailableError
            if "value" in entry:
                model[path] = entry["value"]
            elif entry.get("fileDigest") is None:
                raise ConfigurationUnavailableError
            checksum = entry.get("fileDigest")
            if checksum is not None:
                if not isinstance(checksum, str) or not re.fullmatch(
                    r"[a-f0-9]{64}", checksum
                ):
                    raise ConfigurationUnavailableError
                fingerprints[path.as_posix()] = checksum
        payload = payload_from_files(collect_translations(model, check_area=False))
        return self._verified_bundle(payload, revision), fingerprints

    def _verified_bundle(
        self, payload: dict[str, object], revision: str
    ) -> ConfigurationBundle:
        pointer = _document(self.pointer)
        if pointer is None:
            raise ConfigurationUnavailableError
        version = pointer.get("formatVersion")
        shapes = [(FORMAT_VERSION, set(payload))]
        # Early v4 included preferences, before authored workflows were portable.
        # Only omission of empty sections is lossless. Verify the exact old digest.
        if not payload["workflows"] and not payload["workflowActions"]:
            shapes.append((FORMAT_VERSION, V4_REQUIRED))
        shapes.extend(((3, V3_KEYS), (2, V2_KEYS), (1, V1_KEYS)))
        for fmt, keys in shapes:
            if version is not None and (type(version) is not int or fmt != version):
                continue
            if any(payload[key] for key in payload.keys() - keys):
                continue
            source = {key: payload[key] for key in keys}
            source["formatVersion"] = fmt
            bundle = ConfigurationBundle(canonical(source, aggregate=True))
            if bundle.digest == revision:
                return bundle
        raise ConfigurationUnavailableError

    def _committed_entries(self, revision: str) -> dict[Path, object]:
        entries = self._entries()
        pending = _document(self.journal)
        if pending is not None and pending.get("before") == revision:
            # Partial finalization may have replaced some envelopes. Before the
            # pointer changes the previous view is recoverable from the intent.
            previous = pending.get("previous")
            if not is_string_object(previous):
                raise ConfigurationUnavailableError
            entries.update(
                {resource_path(name): entry for name, entry in previous.items()}
            )
        return entries

    def backup(self, paths: set[Path]) -> dict[str, object]:
        return {path.as_posix(): _document(self.directory / path) for path in paths}

    def initialize(
        self, applied: ConfigurationBundle, overrides: dict[Path, object]
    ) -> None:
        model = split_translations(resource_files(applied))
        # If initialization was interrupted before the first pointer write,
        # reconcile any orphan entries from that attempt as well.
        existing = self._entries().keys() if self.directory.exists() else set[Path]()
        dirty = set(model).union(existing, overrides)
        self.install(
            applied.digest,
            applied.payload()["formatVersion"],
            self.records(model, overrides, dirty),
        )

    @staticmethod
    def records(
        model: dict[Path, object], overrides: dict[Path, object], dirty: set[Path]
    ) -> dict[str, object]:
        entries: dict[str, object] = {}
        for path in sorted(dirty):
            entry: dict[str, object] = {}
            if path in model:
                entry["value"] = model[path]
            if path in overrides:
                entry["fileDigest"] = fingerprint(encode_json(overrides[path]))
            entries[path.as_posix()] = entry or None
        return entries

    def install(
        self, revision: str, version: object, entries: dict[str, object]
    ) -> None:
        for name, entry in sorted(entries.items()):
            raw = encode_json(entry) if entry is not None else None
            write_bytes(self.directory / resource_path(name), raw)
        write_bytes(
            self.pointer,
            encode_json({"sourceDigest": revision, "formatVersion": version}),
        )
