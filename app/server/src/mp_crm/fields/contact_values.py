"""Contact syntax and international number normalization using local metadata."""

from __future__ import annotations

import re
from typing import TYPE_CHECKING

import phonenumbers
from email_validator import EmailNotValidError, validate_email

from mp_crm.fields.text_values import text
from mp_crm.records.errors import fail_rule

if TYPE_CHECKING:
    from mp_crm.records.models import FieldDefinition

PHONE_PATTERN = r"^\+[1-9][0-9]{1,14}$"
_RU_DOMESTIC_LENGTH = 11


def email(field: FieldDefinition, value: object) -> str:
    if not isinstance(value, str):
        fail_rule("must be an email address", field=field.key)
    try:
        result = validate_email(value.strip(), check_deliverability=False).normalized
    except EmailNotValidError:
        fail_rule("must be a valid email address", field=field.key)
    return text(field, result)


def _parse_number(value: str, country: str | None) -> str | None:
    try:
        number = phonenumbers.parse(value, country)
    except phonenumbers.NumberParseException:
        return None
    if not phonenumbers.is_valid_number(number):
        return None
    return phonenumbers.format_number(number, phonenumbers.PhoneNumberFormat.E164)


def phone(field: FieldDefinition, value: object) -> str:
    if not isinstance(value, str):
        fail_rule("must be a phone number string", field=field.key)
    raw = value.strip()
    digits = re.sub(r"[^0-9]", "", raw)
    configured = field.config.get("defaultCountry")
    country = configured if isinstance(configured, str) else None
    candidates: list[tuple[str, str | None]] = []
    if raw.startswith("+"):
        candidates.append(("+" + digits, None))
    else:
        russian_domestic = len(digits) == _RU_DOMESTIC_LENGTH and digits.startswith("8")
        prefer_russian = country in {None, "RU", "KZ"}
        if russian_domestic and prefer_russian:
            candidates.append(("+7" + digits[1:], None))
        if country:
            candidates.append((digits, country))
        candidates.append(("+" + digits, None))
        if russian_domestic and not prefer_russian:
            candidates.append(("+7" + digits[1:], None))
    for candidate, region in candidates:
        result = _parse_number(candidate, region)
        if result is not None:
            return text(field, result)
    return fail_rule("must be a valid international phone number", field=field.key)
