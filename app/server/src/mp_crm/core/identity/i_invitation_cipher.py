"""Private reversible storage needed to show an active link to its administrator."""

from typing import Protocol


class IInvitationCipher(Protocol):
    def seal(self, token: str) -> bytes: ...
    def open(self, ciphertext: bytes) -> str: ...
