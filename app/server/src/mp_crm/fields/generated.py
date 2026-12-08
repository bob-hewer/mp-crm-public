"""Configuration, formatting and wire requirements for stored generated fields."""

from collections.abc import Mapping
from secrets import randbits
from typing import TYPE_CHECKING, cast
from uuid import UUID, uuid1, uuid4, uuid7

from mp_crm.fields.catalogue import SHORT_TEXT_LIMIT
from mp_crm.records.errors import fail_definition, fail_rule

if TYPE_CHECKING:
    from mp_crm.records.models import FieldDefinition

MAX_SAFE_START = 2**53 - 1
MAX_DIGITS = 19
UUID_VERSIONS = (1, 4, 7)
_UUID_GENERATORS = {4: uuid4, 7: uuid7}


def normalize_generated_config(
    kind: str, config: Mapping[str, object]
) -> dict[str, object]:
    if kind == "uuid":
        version = config.get("version", 4)
        unique = config.get("unique", True)
        if (
            config.keys() - {"version", "unique"}
            or type(version) is not int
            or version not in UUID_VERSIONS
            or type(unique) is not bool
        ):
            fail_definition("UUID requires version 1, 4 or 7 and a boolean unique flag")
        return {"version": version, "unique": unique}
    prefix, suffix = config.get("prefix", ""), config.get("suffix", "")
    if (
        config.keys() - {"prefix", "suffix", "digits", "start"}
        or not isinstance(prefix, str)
        or not isinstance(suffix, str)
        or "\0" in prefix + suffix
        or len(prefix) + len(suffix) > SHORT_TEXT_LIMIT - MAX_DIGITS
    ):
        fail_definition("Invalid numerator prefix, suffix or configuration")
    digits, start = config.get("digits", 6), config.get("start", 1)
    if type(digits) is not int or not 1 <= digits <= MAX_DIGITS:
        fail_definition("Numerator digits must be an integer from 1 to 19")
    if type(start) is not int or not 0 <= start <= MAX_SAFE_START:
        fail_definition("Numerator start must be a nonnegative safe integer")
    return {"prefix": prefix, "suffix": suffix, "digits": digits, "start": start}


def generate_record_uuid(field: FieldDefinition) -> str:
    version = cast("int", field.config["version"])
    if version == 1:
        # Mark the random 48-bit node as multicast, avoiding a host MAC address.
        identifier = uuid1(node=randbits(48) | (1 << 40))
    else:
        identifier = _UUID_GENERATORS[version]()
    return str(identifier)


def decode_record_uuid(field: FieldDefinition, value: object) -> str:
    if not isinstance(value, str):
        fail_rule("must be a UUID", field=field.key)
    try:
        identifier = UUID(value)
    except ValueError:
        fail_rule("must be a UUID", field=field.key)
    return str(identifier)


def format_record_number(field: FieldDefinition, number: int) -> str:
    digits = cast("int", field.config["digits"])
    return f"{field.config['prefix']}{number:0{digits}d}{field.config['suffix']}"
