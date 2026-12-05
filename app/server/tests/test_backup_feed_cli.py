import json
from pathlib import Path
from uuid import uuid4

import pytest

from mp_crm.bootstrap.backup_feed_cli import main
from mp_crm.core.configuration.backup_archive import (
    decode_archive_with_identities,
    encode_archive,
)
from mp_crm.core.configuration.backup_resources import pack_json


def test_offline_conversion_changes_only_confirmed_feed_slots(tmp_path: Path) -> None:
    field, admin = str(uuid4()), str(uuid4())
    row_key = "mp_record_feed/[1]"
    retired = "retired:" + "7" * 64
    changes = {
        "name": {"fieldId": field, "after": field},
        "email": {"fieldId": "Contact.email"},
        "former": {"fieldId": retired},
    }
    feed = {
        row_key: {"object_id": "Contact", "changes": changes},
        "mp_record_comment/[]": {"fieldId": field},
    }
    other = {"records:Contact": b'{ "unrelated": "section" }'}
    hints = {admin: "user:administrator"}
    original = encode_archive(
        other | {"collaboration": pack_json(feed)}, identity_hints=hints
    )
    archive, registry, output, copied = (
        tmp_path / name for name in ("in.zip", "fields.json", "out.zip", "copy.zip")
    )
    archive.write_bytes(original)
    registry.write_bytes(pack_json({field: "Contact.name"}))

    main(list(map(str, (archive, registry, output))))
    sections, restored_hints = decode_archive_with_identities(output.read_bytes())
    assert archive.read_bytes() == original
    assert restored_hints == hints
    changes["name"]["fieldId"] = "Contact.name"
    assert sections == other | {"collaboration": pack_json(feed)}
    main(list(map(str, (output, registry, copied))))
    assert copied.read_bytes() == output.read_bytes()
    for destination in (archive, output, registry):
        before = destination.read_bytes()
        with pytest.raises(SystemExit) as failure:
            main(list(map(str, (archive, registry, destination))))
        assert failure.value.code == 1
        assert destination.read_bytes() == before
    assert set(tmp_path.iterdir()) == {archive, registry, output, copied}


@pytest.mark.parametrize(
    "problem",
    [
        "unknown",
        "wrongOwner",
        "duplicateUuid",
        "duplicateAddress",
        "invalidField",
        "badPortable",
    ],
)
def test_failed_conversion_leaves_no_output(tmp_path: Path, problem: str) -> None:
    one, two = str(uuid4()), str(uuid4())
    archive, registry, output = (
        tmp_path / name for name in ("in.zip", "fields.json", "out.zip")
    )
    fields = {one: "Contact.name", two: "Contact.email"}
    changes = {"name": {"fieldId": one}, "email": {"fieldId": two}}
    if problem == "unknown":
        del fields[two]
    elif problem == "wrongOwner":
        fields[two] = "User.email"
    elif problem == "duplicateAddress":
        fields[two] = fields[one]
    elif problem == "invalidField":
        fields[two] = "Contact."
    elif problem == "badPortable":
        changes["email"]["fieldId"] = "Contact.name"
    registry.write_text(
        f'{{"{one}":"Contact.name","{one}":"Contact.email"}}'
        if problem == "duplicateUuid"
        else json.dumps(fields)
    )
    original = encode_archive(
        {
            "collaboration": pack_json(
                {"mp_record_feed/[1]": {"object_id": "Contact", "changes": changes}}
            )
        }
    )
    archive.write_bytes(original)
    with pytest.raises(SystemExit) as failure:
        main(list(map(str, (archive, registry, output))))
    assert failure.value.code == 1
    assert archive.read_bytes() == original
    assert not output.exists()
    assert set(tmp_path.iterdir()) == {archive, registry}
