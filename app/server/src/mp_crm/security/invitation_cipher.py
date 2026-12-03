"""Authenticated link encryption with a durable private key outside the database."""

from cryptography.fernet import InvalidToken

from mp_crm.core.identity.errors import IdentityValidationError
from mp_crm.security.secret_cipher import SecretCipher


class InvitationCipher(SecretCipher):
    def open(self, ciphertext: bytes) -> str:
        try:
            return super().open(ciphertext)
        except (InvalidToken, UnicodeDecodeError):
            message = "Сохраненную ссылку не удалось прочитать; обновите приглашение"
            raise IdentityValidationError(message) from None
