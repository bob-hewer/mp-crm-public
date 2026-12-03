"""Durable metadata files and publication intent. Callers hold the publisher lock."""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import TYPE_CHECKING

from mp_crm.core.configuration.bundle import FORMAT_VERSION, ConfigurationBundle
from mp_crm.core.configuration.errors import (
    ConfigurationConflictError,
    ConfigurationInvalidError,
    ConfigurationUnavailableError,
)
from mp_crm.core.configuration.resource_documents import (
    editable_files,
    merge_resource_files,
    payload_files,
    payload_from_files,
    resource_files,
)
from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.records.errors import DefinitionError, ValueValidationError
from mp_crm.records.field_settings import changed_property
from mp_crm.records.metadata_protection import repair_metadata
from mp_crm.resources.metadata_checkpoint import MetadataCheckpoint
from mp_crm.resources.metadata_file_io import (
    encode_json,
    encode_resource,
    fingerprint,
    read_bytes,
    resource_limit,
    resource_path,
    sync_directory,
    write_bytes,
)
from mp_crm.resources.metadata_migration import factory_payload, migrate_resource_tree
from mp_crm.resources.source_repair import ordinary_directory, parse_source
from mp_crm.resources.translation_files import collect_translations, split_translations

if TYPE_CHECKING:
    from collections.abc import Mapping, Sequence

    from mp_crm.records.models import ObjectDefinition


def _dirty(old: dict[Path, object], new: dict[Path, object]) -> list[Path]:
    return sorted(
        path for path in old.keys() | new.keys() if old.get(path) != new.get(path)
    )


def _validation_message(
    previous: dict[Path, object], candidate: dict[Path, object], exc: Exception
) -> str:
    changes: list[str] = []
    for path in _dirty(previous, candidate):
        prop = changed_property(previous.get(path), candidate.get(path)) or "document"
        changes.append(f"{path.as_posix()} ({prop})")
    return f"{', '.join(changes)}: {exc}" if changes else str(exc)


def _matches(raw: bytes | None, files: dict[Path, object], path: Path) -> bool:
    if raw is None or path not in files:
        return raw is None and path not in files
    try:
        return encode_json(
            parse_source(raw, limit=resource_limit(path))
        ) == encode_json(files[path])
    except DefinitionError:
        return False


def _scoped_documents(
    changes: Mapping[Path, tuple[object | None, object | None]],
) -> tuple[dict[Path, object], dict[Path, object]]:
    # These resources are complete documents without factory overlays.
    for path in changes:
        resource_path(path.as_posix())
        match path.parts:
            case (
                ("navigation", "main.json")
                | ("objects", _, "layouts", _)
                | ("workflows" | "workflow-actions", _)
            ):
                continue
            case _:
                raise ConfigurationInvalidError
    return (
        {path: old for path, (old, _) in changes.items() if old is not None},
        {path: new for path, (_, new) in changes.items() if new is not None},
    )


class FileSourceArchive:
    def __init__(
        self, root: Path | None, factory: Sequence[ObjectDefinition] = ()
    ) -> None:
        self._root = root
        self._factory = tuple(factory)
        self._defaults = payload_files(factory_payload(factory))

    def _directory(self) -> Path:
        if self._root is None or not self._root.is_absolute():
            raise ConfigurationUnavailableError
        return ordinary_directory(self._root)

    async def checkpoint(self) -> ConfigurationBundle:
        bundle, _ = MetadataCheckpoint(self._directory()).load()
        return bundle

    def _overrides(self, bundle: ConfigurationBundle) -> dict[Path, object]:
        return split_translations(
            editable_files(resource_files(bundle), self._defaults)
        )

    async def recover(self, applied: ConfigurationBundle) -> None:
        root = self._directory()
        journal = root / ".publication.json"
        checkpoint = MetadataCheckpoint(root)
        saved = checkpoint.marker()
        pending = read_bytes(journal)
        if saved is not None and saved != applied.digest and pending is None:
            raise ConfigurationConflictError
        if saved is None or not (root / "metadata").exists():
            created = migrate_resource_tree(root, applied, self._factory)
            if not created:
                self._migrate_common_labels(root / "metadata")
            sync_directory(root)
        if saved is None:
            checkpoint.initialize(applied, self._overrides(applied))
        if pending is not None:
            self._finish(root, json.loads(pending), applied.digest)
            write_bytes(journal, None)
        if saved is None or (root / "current.json").exists():
            for path in root.iterdir():
                if path.name == "current.json" or re.fullmatch(
                    r"[a-f0-9]{64}\.json", path.name
                ):
                    write_bytes(path, None)

    async def recover_pending(self, committed_revision: str | None) -> None:
        """Finish an old publication before an installer changes the applied model."""
        root = self._directory()
        checkpoint = MetadataCheckpoint(root)
        if checkpoint.marker() is not None:
            checkpoint.load()
        journal = root / ".publication.json"
        raw = read_bytes(journal)
        if raw is None:
            return
        intent: object = json.loads(raw)
        if not is_string_object(intent):
            raise ConfigurationUnavailableError
        revision = committed_revision
        if intent.get("installer") is True:
            # A rebase describes a factory change that was already committed.
            revision = intent.get("after")
        elif revision is None:
            # Prior to the first successful publication the DB stamp is NULL.
            revision = intent.get("before")
        if not isinstance(revision, str):
            raise ConfigurationUnavailableError
        self._finish(root, intent, revision)
        write_bytes(journal, None)

    def _migrate_common_labels(self, tree: Path) -> None:
        # Keep the original aggregate through all destination writes. If power
        # fails the next migration resumes with the unmodified source.
        for source in tree.glob("i18n/*/common.json"):
            raw = read_bytes(source)
            if raw is None:
                continue
            try:
                labels = parse_source(raw)
            except DefinitionError:
                continue
            if not is_string_object(labels) or not any(
                key.startswith("ui.") for key in labels
            ):
                continue
            relative = source.relative_to(tree)
            grouped = split_translations({relative: labels})
            common = grouped.pop(relative)
            for path in grouped:
                target = read_bytes(tree / path, resource=path)
                if target is not None and not _matches(target, grouped, path):
                    message = f"{path.as_posix()}: conflicting legacy translation file"
                    raise ConfigurationInvalidError(message)
                self._repair(tree, path, target, grouped)
            self._repair(tree, relative, raw, {relative: common})

    async def rebase_install(self, applied: ConfigurationBundle) -> None:
        """Reconcile a committed installer migration and preserved editor overrides."""
        root = self._directory()
        checkpoint = MetadataCheckpoint(root)
        journal = root / ".publication.json"
        if checkpoint.marker() is None or read_bytes(journal) is not None:
            await self.recover(applied)
            return
        before, previous = checkpoint.load()
        desired = self._overrides(applied)
        targets = {
            path.as_posix(): fingerprint(encode_json(value))
            for path, value in desired.items()
        }
        expected: dict[str, str | None] = {}
        changed = {
            name
            for name in previous.keys() | targets.keys()
            if previous.get(name) != targets.get(name)
        }
        for name in changed:
            path = Path(name)
            raw = read_bytes(root / "metadata" / path, resource=path)
            if _matches(raw, desired, path):
                continue
            try:
                current = (
                    fingerprint(
                        encode_json(parse_source(raw, limit=resource_limit(path)))
                    )
                    if raw is not None
                    else None
                )
            except DefinitionError:
                current = "invalid"
            if previous.get(name) != current:
                message = f"{name}: manual change conflicts with installer migration"
                raise ConfigurationInvalidError(message)
            expected[name] = fingerprint(raw)
        if before.digest != applied.digest or previous != targets:
            self._intent(
                before,
                applied,
                expected,
                {Path(name) for name in changed},
                desired,
                installer=True,
            )
        await self.recover(applied)

    def _finish(self, root: Path, intent: object, revision: str) -> None:
        if not is_string_object(intent):
            raise ConfigurationUnavailableError
        if revision == intent.get("before") and revision != intent.get("after"):
            return
        if revision != intent.get("after"):
            raise ConfigurationConflictError
        expected = intent.get("expected")
        writes = intent.get("writes")
        entries = intent.get("next")
        if (
            not is_string_object(expected)
            or not is_string_object(writes)
            or not is_string_object(entries)
        ):
            raise ConfigurationUnavailableError
        if writes.keys() != expected.keys():
            raise ConfigurationUnavailableError
        for name, observed in expected.items():
            path = resource_path(name)
            target = root / "metadata" / path
            # A post-prepare external edit is pending input for the next Reload.
            # An already installed entry is also safe to skip after interruption.
            current = read_bytes(target, resource=path)
            if fingerprint(current) == observed:
                desired = writes[name]
                write_bytes(
                    target,
                    encode_json(desired) if desired is not None else None,
                    expected=current,
                )
        MetadataCheckpoint(root).install(
            revision, intent.get("formatVersion", FORMAT_VERSION), entries
        )

    def _intent(  # noqa: PLR0913 - explicit revision, resource delta and installer ownership.
        self,
        before: ConfigurationBundle,
        candidate: ConfigurationBundle,
        expected: dict[str, str | None],
        dirty: set[Path],
        overrides: dict[Path, object],
        *,
        installer: bool = False,
        scoped: bool = False,
    ) -> None:
        root = self._directory()
        checkpoint = MetadataCheckpoint(root)
        if scoped:
            new_model = overrides
            changed = dirty
            version = FORMAT_VERSION
        else:
            old_model = split_translations(resource_files(before))
            new_model = split_translations(resource_files(candidate))
            changed = dirty.union(_dirty(old_model, new_model))
            version = candidate.payload()["formatVersion"]
        # Persist only the affected contents. A restart can finish the exact
        # committed revision even if the packaged factory has since changed.
        write_bytes(
            root / ".publication.json",
            encode_json(
                {
                    "before": before.digest,
                    "after": candidate.digest,
                    "formatVersion": version,
                    "installer": installer,
                    "expected": expected,
                    "writes": {name: overrides.get(Path(name)) for name in expected},
                    "previous": checkpoint.backup(changed),
                    "next": checkpoint.records(new_model, overrides, changed),
                }
            ),
        )

    async def prepare(
        self,
        before: ConfigurationBundle,
        candidate: ConfigurationBundle,
        *,
        manual: bool = False,
        dirty: Mapping[Path, tuple[object | None, object | None]] | None = None,
    ) -> None:
        await self.recover(before)
        observed: dict[Path, bytes | None] = {}
        if manual:
            current, _, observed = self._candidate()
            if current.digest != candidate.digest:
                raise ConfigurationConflictError
        scoped = dirty is not None and not manual
        if dirty is None or manual:
            old, new = self._overrides(before), self._overrides(candidate)
        else:
            old, new = _scoped_documents(dirty)
        root = self._directory()
        expected: dict[str, str | None] = {}
        changed = set(_dirty(old, new))
        for path in sorted(changed):
            raw = (
                observed.get(path)
                if manual
                else read_bytes(root / "metadata" / path, resource=path)
            )
            if path in new:
                encode_resource(path, new[path])
            if manual and _matches(raw, new, path):
                continue
            if not manual and not _matches(raw, old, path):
                raise ConfigurationConflictError
            expected[path.as_posix()] = fingerprint(raw)
        if before.digest != candidate.digest:
            self._intent(before, candidate, expected, changed, new, scoped=scoped)

    async def read(
        self, applied: ConfigurationBundle
    ) -> tuple[ConfigurationBundle, tuple[str, ...]]:
        await self.recover(applied)
        bundle, diagnostics, _ = self._candidate()
        return bundle, diagnostics

    def _candidate(
        self,
    ) -> tuple[ConfigurationBundle, tuple[str, ...], dict[Path, bytes | None]]:
        root = ordinary_directory(self._directory() / "metadata")
        checkpoint, _ = MetadataCheckpoint(self._directory()).load()
        previous = self._overrides(checkpoint)
        files, observed, diagnostics = self._read_tree(root, previous)
        try:
            result, corrected = self._validate_files(files, checkpoint)
        except (
            ConfigurationInvalidError,
            DefinitionError,
            ValueValidationError,
        ) as error:
            invalid, restored = self._repairable_files(files, previous, checkpoint)
            if not invalid:
                raise ConfigurationInvalidError(
                    _validation_message(previous, files, error)
                ) from error
            try:
                result, corrected = self._validate_files(restored, checkpoint)
            except (
                ConfigurationInvalidError,
                DefinitionError,
                ValueValidationError,
            ) as exc:
                message = _validation_message(previous, files, exc)
                raise ConfigurationInvalidError(message) from exc
            for path in invalid:
                self._repair(root, path, observed[path], restored)
                observed[path] = (
                    encode_resource(path, restored[path]) if path in restored else None
                )
                diagnostics.append(
                    f"{path.as_posix()}: restored invalid resource from checkpoint"
                )
        for path, (overrides, prop) in corrected.items():
            self._repair(root, path, observed.get(path), overrides)
            observed[path] = (
                encode_resource(path, overrides[path]) if path in overrides else None
            )
            diagnostics.append(f"{path.as_posix()}: restored protected property {prop}")
        return result, tuple(diagnostics), observed

    def _repairable_files(
        self,
        files: dict[Path, object],
        previous: dict[Path, object],
        checkpoint: ConfigurationBundle,
    ) -> tuple[list[Path], dict[Path, object]]:
        invalid: list[Path] = []
        restored = files.copy()
        for path in _dirty(previous, files):
            if path not in files or (
                path not in previous and path not in self._defaults
            ):
                continue
            try:
                self._validate_files(previous | {path: files[path]}, checkpoint)
            except (ConfigurationInvalidError, DefinitionError, ValueValidationError):
                invalid.append(path)
                if path in previous:
                    restored[path] = previous[path]
                else:
                    restored.pop(path)
        # Re-evaluate the suspected resources with the other edits present.
        # A layout may be valid only together with a newly authored field.
        for path in tuple(invalid):
            combined = restored | {path: files[path]}
            try:
                self._validate_files(combined, checkpoint)
            except (ConfigurationInvalidError, DefinitionError, ValueValidationError):
                continue
            restored = combined
            invalid.remove(path)
        return invalid, restored

    def _validate_files(
        self, files: dict[Path, object], checkpoint: ConfigurationBundle
    ) -> tuple[ConfigurationBundle, dict[Path, tuple[dict[Path, object], str]]]:
        payload = payload_from_files(
            merge_resource_files(collect_translations(files), self._defaults)
        )
        corrected = repair_metadata(
            payload, factory_payload(self._factory), checkpoint.payload()
        )
        result = ConfigurationBundle.parse(corrected, installed=True)
        original, fixed = payload_files(payload), payload_files(corrected)
        overrides = split_translations(editable_files(fixed, self._defaults))
        repairs = {
            path: (
                overrides,
                changed_property(original.get(path), fixed.get(path)) or "definition",
            )
            for path in _dirty(original, fixed)
        }
        return result, repairs

    def _read_tree(
        self, root: Path, previous: dict[Path, object]
    ) -> tuple[dict[Path, object], dict[Path, bytes | None], list[str]]:
        raw_files: dict[Path, bytes | None] = {}
        files: dict[Path, object] = {}
        diagnostics: list[str] = []
        for directory, folders, names in root.walk(on_error=_walk_error):
            for folder in folders:
                ordinary_directory(directory / folder)
            for name in sorted(names):
                if not name.endswith(".json"):
                    continue
                path = (directory / name).relative_to(root)
                raw = read_bytes(root / path, resource=path)
                if raw is None:
                    raise ConfigurationConflictError
                raw_files[path] = raw
                try:
                    files[path] = parse_source(raw, limit=resource_limit(path))
                except DefinitionError as exc:
                    if path not in previous and path not in self._defaults:
                        message = f"{path.as_posix()}: {exc}"
                        raise ConfigurationInvalidError(message) from exc
                    if path in previous:
                        files[path] = previous[path]
                    diagnostics.append(
                        f"{path.as_posix()}: restored unreadable JSON from checkpoint"
                    )
                    self._repair(root, path, raw, files)
                    raw_files[path] = (
                        encode_json(files[path]) if path in files else None
                    )
        return files, raw_files, diagnostics

    @staticmethod
    def _repair(
        root: Path, path: Path, expected: bytes | None, files: dict[Path, object]
    ) -> None:
        raw = encode_resource(path, files[path]) if path in files else None
        if not write_bytes(root / path, raw, expected=expected):
            raise ConfigurationConflictError


def _walk_error(exc: OSError) -> None:
    raise exc
