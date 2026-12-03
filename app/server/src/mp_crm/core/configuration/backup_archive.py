"""Versioned ZIP transport for selective CRM backups."""

import hashlib
import io
import json
from zipfile import ZIP_DEFLATED, BadZipFile, ZipFile

from mp_crm.core.configuration.errors import ConfigurationInvalidError
from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object

FORMAT_VERSION = 1
MAX_MEMBERS = 10_000
MAX_COMPRESSED = 128 * 1024 * 1024
MAX_EXPANDED = 512 * 1024 * 1024


class InvalidBackupError(ConfigurationInvalidError):
    """The supplied archive is damaged or uses an unsupported format."""


def encode_archive(sections: dict[str, bytes]) -> bytes:
    """Assign storage names independently of user-defined object keys."""
    if len(sections) >= MAX_MEMBERS or sum(map(len, sections.values())) > MAX_EXPANDED:
        msg = "Backup exceeds archive limits"
        raise InvalidBackupError(msg)
    entries: list[dict[str, str]] = []
    output = io.BytesIO()
    with ZipFile(output, "w", compression=ZIP_DEFLATED) as archive:
        for index, (key, payload) in enumerate(sorted(sections.items())):
            path = f"sections/{index}"
            archive.writestr(path, payload)
            entries.append(
                {
                    "key": key,
                    "path": path,
                    "sha256": hashlib.sha256(payload).hexdigest(),
                }
            )
        manifest = json.dumps(
            {"format": "MP_CRM", "version": FORMAT_VERSION, "entries": entries}
        ).encode()
        if sum(map(len, sections.values())) + len(manifest) > MAX_EXPANDED:
            msg = "Backup exceeds archive limits"
            raise InvalidBackupError(msg)
        archive.writestr("manifest.json", manifest)
    result = output.getvalue()
    if len(result) > MAX_COMPRESSED:
        msg = "Backup exceeds compressed size limit"
        raise InvalidBackupError(msg)
    return result


def decode_archive(content: bytes) -> dict[str, bytes]:
    if len(content) > MAX_COMPRESSED:
        msg = "Backup exceeds compressed size limit"
        raise InvalidBackupError(msg)
    try:
        with ZipFile(io.BytesIO(content)) as archive:
            return _read_sections(archive)
    except InvalidBackupError:
        raise
    except (
        BadZipFile,
        KeyError,
        UnicodeError,
        json.JSONDecodeError,
        RuntimeError,
        EOFError,
    ) as exc:
        msg = "Unreadable backup archive"
        raise InvalidBackupError(msg) from exc


def _read_sections(archive: ZipFile) -> dict[str, bytes]:
    members = archive.infolist()
    if (
        len(members) > MAX_MEMBERS
        or sum(member.file_size for member in members) > MAX_EXPANDED
    ):
        msg = "Backup exceeds archive limits"
        raise InvalidBackupError(msg)
    manifest = json.loads(archive.read("manifest.json"))
    if (
        not is_string_object(manifest)
        or manifest.get("format") != "MP_CRM"
        or manifest.get("version") != FORMAT_VERSION
    ):
        msg = "Unsupported backup format"
        raise InvalidBackupError(msg)
    entries = manifest.get("entries")
    if not is_object_array(entries) or len(members) != len(entries) + 1:
        msg = "Invalid backup manifest"
        raise InvalidBackupError(msg)
    sections: dict[str, bytes] = {}
    for index, entry in enumerate(entries):
        path = f"sections/{index}"
        if not is_string_object(entry) or entry.get("path") != path:
            msg = "Invalid backup section"
            raise InvalidBackupError(msg)
        key = entry.get("key")
        if not isinstance(key, str) or not key or key in sections:
            msg = "Duplicate or invalid section key"
            raise InvalidBackupError(msg)
        payload = archive.read(path)
        if hashlib.sha256(payload).hexdigest() != entry.get("sha256"):
            msg = "Backup checksum mismatch"
            raise InvalidBackupError(msg)
        sections[key] = payload
    return sections
