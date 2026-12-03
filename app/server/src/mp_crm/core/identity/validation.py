"""The existing account input policy without transport-specific models."""

import re

from mp_crm.core.identity.errors import IdentityValidationError

MIN_PASSWORD_LENGTH = 14
MAX_PASSWORD_LENGTH = 1024
MAX_EMAIL_LENGTH = 254
MAX_DISPLAY_NAME_LENGTH = 200
MAX_USERNAME_LENGTH = 254
_USERNAME = re.compile(r"[a-z][a-z0-9._]{7,253}")
_EMAIL = re.compile(
    r"^[a-z0-9!#$%&'*+/=?^_`{|}~-]+"
    r"(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@"
    r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$"
)


def normalize_email(value: object) -> str:
    """Trim and lowercase ordinary ASCII mailbox addresses, without DNS lookup."""
    if not isinstance(value, str):
        message = "email must be a string"
        raise IdentityValidationError(message)
    normalized = value.strip().lower()
    if len(normalized) > MAX_EMAIL_LENGTH or not _EMAIL.fullmatch(normalized):
        message = "email must be a valid mailbox address of at most 254 characters"
        raise IdentityValidationError(message)
    return normalized


def normalize_username(value: object) -> str:
    """Case-insensitive Latin username, separate from the display name."""
    if not isinstance(value, str) or not _USERNAME.fullmatch(value.strip().lower()):
        message = (
            "Логин: от 8 до 254 латинских букв, цифр, точек и подчеркиваний; "
            "первый символ — буква"
        )
        raise IdentityValidationError(message)
    return value.strip().lower()


def normalize_identifier(value: object) -> str:
    if isinstance(value, str) and "@" in value:
        return normalize_email(value)
    return normalize_username(value)


def normalize_display_name(value: object) -> str:
    """Keep the existing 1..200 character policy after trimming."""
    if (
        not isinstance(value, str)
        or not 1 <= len(value.strip()) <= MAX_DISPLAY_NAME_LENGTH
    ):
        message = "display name must contain 1 to 200 characters"
        raise IdentityValidationError(message)
    normalized = value.strip()
    if "\x00" in normalized:
        message = "display name must not contain NUL"
        raise IdentityValidationError(message)
    try:
        normalized.encode("utf-8")
    except UnicodeEncodeError:
        message = "display name must contain valid Unicode characters"
        raise IdentityValidationError(message) from None
    return normalized


def validate_password(value: object, *, new_password: bool = True) -> None:
    """Validate length, not character composition; never trim the password."""
    minimum = MIN_PASSWORD_LENGTH if new_password else 1
    if not isinstance(value, str) or not minimum <= len(value) <= MAX_PASSWORD_LENGTH:
        message = f"password must contain {minimum} to {MAX_PASSWORD_LENGTH} characters"
        raise IdentityValidationError(message)
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        message = "password must contain valid Unicode characters"
        raise IdentityValidationError(message) from None


def validate_password_confirmation(password: str, confirmation: str) -> None:
    validate_password(password)
    if password != confirmation:
        message = "Пароли не совпадают"
        raise IdentityValidationError(message)


def validate_version(value: object) -> None:
    """bool is not an account version even though Python considers it an int."""
    if type(value) is not int or value < 1:
        message = "expected version must be a positive integer"
        raise IdentityValidationError(message)
