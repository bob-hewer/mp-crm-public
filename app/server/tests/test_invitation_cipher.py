"""Durable private link keys, independent of login passwords and database rows."""

from base64 import urlsafe_b64decode, urlsafe_b64encode
from pathlib import Path

import pytest

from mp_crm.core.identity.errors import IdentityValidationError
from mp_crm.security.auth_tokens import create_token
from mp_crm.security.invitation_cipher import InvitationCipher


def test_link_cipher_survives_new_instance_and_rejects_tampering(
    tmp_path: Path,
) -> None:
    path = tmp_path / "private" / "key"
    first = InvitationCipher(path)
    token = create_token()
    ciphertext = first.seal(token)
    assert token.encode() not in ciphertext
    assert token not in repr(first)
    assert InvitationCipher(path).open(ciphertext) == token
    tampered = bytearray(urlsafe_b64decode(ciphertext))
    tampered[-1] ^= 1
    with pytest.raises(IdentityValidationError):
        first.open(urlsafe_b64encode(tampered))
