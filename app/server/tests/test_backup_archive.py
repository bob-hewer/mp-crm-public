import io
from zipfile import ZipFile

import pytest

from mp_crm.core.configuration.backup_archive import (
    InvalidBackupError,
    decode_archive,
    encode_archive,
)
from mp_crm.core.configuration.backup_plan import RestorePlan
from mp_crm.core.configuration.backup_resources import revision


def test_archive_roundtrip_preserves_every_section() -> None:
    sections = {
        "schema": b'{"version":3}',
        "records:Contact": b"[]",
        "blob:test": bytes(range(256)),
    }
    assert decode_archive(encode_archive(sections)) == sections


def test_archive_refuses_payload_with_invalid_checksum() -> None:
    source = encode_archive({"records:Contact": b"[]"})
    damaged = io.BytesIO()
    with ZipFile(io.BytesIO(source)) as archive, ZipFile(damaged, "w") as replacement:
        for name in archive.namelist():
            replacement.writestr(
                name, b"{}" if name == "sections/0" else archive.read(name)
            )
    with pytest.raises(InvalidBackupError, match="checksum"):
        decode_archive(damaged.getvalue())


def test_conflict_replaced_only_at_the_previewed_revision() -> None:
    restore = RestorePlan({"records:Album/1": revision(b"local during preview")})
    assert not restore.accept("records:Album", "1", b"edited meanwhile", b"archived")
    assert restore.report()["skippedConflicts"] == 1
    assert restore.accept("records:Album", "1", b"local during preview", b"archived")
