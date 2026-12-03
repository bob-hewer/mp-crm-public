"""Versioned ZIP transport for selective CRM backups."""

import hashlib
import io
import json
import re
from uuid import UUID
from zipfile import ZIP_DEFLATED, BadZipFile, ZipFile

from mp_crm.core.configuration.errors import ConfigurationInvalidError
from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object

FORMAT_VERSION = 1
MAX_MEMBERS = 10_000
MAX_COMPRESSED = 128 * 1024 * 1024
MAX_EXPANDED = 512 * 1024 * 1024


class InvalidBackupError(ConfigurationInvalidError):
    """The supplied archive is damaged or uses an unsupported format."""


def _public_identity(value: object, *, logical_key: bool) -> str | None:
    # Only callers handling declared identity columns may use this helper.
    # Archive payloads, malformed references and composite row documents
    # must never be copied into an error response.
    if isinstance(value, UUID):
        return str(value)
    if not isinstance(value, str):
        return None
    if logical_key and re.fullmatch(r"[a-zA-Z][a-zA-Z0-9_]{0,99}", value):
        return value
    try:
        return str(UUID(value))
    except ValueError:
        return None


def dependency_issue(  # noqa: PLR0913 - explicit diagnostic boundary.
    *,
    section: str,
    entity: str,
    identity: object,
    field: str,
    reference: object,
    expected: str,
    reason: str,
) -> dict[str, object]:
    """Describe a failed typed edge using metadata and safe identifiers only."""
    return {
        "code": "dependency",
        "stage": "resolveDependencies",
        "section": section
        if re.fullmatch(r"[A-Za-z][A-Za-z0-9_:-]{0,160}", section)
        else "archive",
        "entity": entity,
        "identity": _public_identity(
            identity, logical_key=entity in {"mp_task_board_list", "field", "counter"}
        ),
        "field": field
        if re.fullmatch(r"[A-Za-z][A-Za-z0-9_.]{0,160}", field)
        else "field",
        "reference": _public_identity(
            reference, logical_key=expected in {"objectKey", "field", "taskBoardList"}
        ),
        "expected": expected,
        "reason": reason,
    }


class BackupDependencyError(InvalidBackupError):
    def __init__(self, issues: list[dict[str, object]]) -> None:
        super().__init__("Archive dependencies cannot be resolved")
        self.issues = issues


def encode_archive(
    sections: dict[str, bytes], *, identity_hints: dict[str, str] | None = None
) -> bytes:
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
            {
                "format": "MP_CRM",
                "version": FORMAT_VERSION,
                "entries": entries,
                **({"identityHints": identity_hints} if identity_hints else {}),
            }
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
    return decode_archive_with_identities(content)[0]


def decode_archive_with_identities(
    content: bytes,
) -> tuple[dict[str, bytes], dict[str, str]]:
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


def _read_sections(archive: ZipFile) -> tuple[dict[str, bytes], dict[str, str]]:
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
    return sections, _identity_hints(manifest.get("identityHints", {}))


def archive_uuid(value: object) -> str | None:
    if isinstance(value, str):
        try:
            if value == str(UUID(value)):
                return value
        except ValueError:
            pass
    return None


def _identity_hints(hints: object) -> dict[str, str]:
    msg = "Invalid archive identity hints"
    if not is_string_object(hints):
        raise InvalidBackupError(msg)
    identities: dict[str, str] = {}
    for key, value in hints.items():
        if (
            archive_uuid(key) is None
            or not isinstance(value, str)
            or not (
                value in {"user:administrator", "user:system"}
                or re.fullmatch(r"role:[a-zA-Z0-9_-]{1,63}", value)
            )
        ):
            raise InvalidBackupError(msg)
        identities[key] = value
    return identities
