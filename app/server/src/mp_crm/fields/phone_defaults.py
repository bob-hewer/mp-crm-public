"""Administrative defaults and conservative inference from the server IANA zone."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path
from zoneinfo import TZPATH, ZoneInfo, ZoneInfoNotFoundError

import phonenumbers

from mp_crm.fields.catalogue import PHONE_FORMATS
from mp_crm.records.errors import fail_value

_ZONE_TABLE_REQUIRED_COLUMNS = 3


@dataclass(frozen=True, slots=True)
class PhoneDefaultsState:
    revision: int
    default_country: str | None
    display_format: str
    detected_country: str | None
    time_zone: str

    def payload(self) -> dict[str, object]:
        return {
            "revision": self.revision,
            "defaultCountry": self.default_country,
            "displayFormat": self.display_format,
            "detectedCountry": self.detected_country,
            "timeZone": self.time_zone,
        }


def validate_phone_defaults(country: str | None, display_format: str) -> None:
    if country is not None and country not in phonenumbers.SUPPORTED_REGIONS:
        fail_value("defaultCountry must be a supported ISO country code")
    if display_format not in PHONE_FORMATS:
        fail_value("Unsupported phone displayFormat")


def country_for_zone(time_zone: str, zone_table: str) -> str | None:
    countries = {
        country
        for line in zone_table.splitlines()
        if line and not line.startswith("#")
        for columns in [line.split("\t")]
        if len(columns) >= _ZONE_TABLE_REQUIRED_COLUMNS and columns[2] == time_zone
        for country in columns[0].split(",")
        if country in phonenumbers.SUPPORTED_REGIONS
    }
    return next(iter(countries)) if len(countries) == 1 else None


def server_phone_defaults() -> tuple[str, str | None]:
    candidate = os.environ.get("TZ", "").lstrip(":")
    if not candidate:
        try:
            candidate = Path("/etc/timezone").read_text(encoding="utf-8").strip()
        except OSError:
            resolved = str(Path("/etc/localtime").resolve())
            candidate = (
                resolved.split("/zoneinfo/", 1)[-1]
                if "/zoneinfo/" in resolved
                else "UTC"
            )
    try:
        ZoneInfo(candidate)
    except (ZoneInfoNotFoundError, ValueError):
        candidate = "UTC"
    for path in TZPATH:
        try:
            zone_table = (Path(path) / "zone.tab").read_text(encoding="utf-8")
        except OSError:
            continue
        country = country_for_zone(candidate, zone_table)
        if country:
            return candidate, country
    return candidate, None
