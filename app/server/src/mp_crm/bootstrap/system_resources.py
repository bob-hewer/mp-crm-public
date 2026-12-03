"""Load the single shipped metadata source from the installed distribution."""

from importlib.metadata import distribution
from pathlib import Path

from mp_crm.records.definitions import load_definitions
from mp_crm.records.system_catalogue import SystemCatalogue


def system_source_directory() -> Path:
    """Resolve the actual installed package source, including editable installs."""
    directory = distribution("mp-crm-server").locate_file("mp_crm/_system_metadata")
    return Path(str(directory)).resolve(strict=True)


def system_catalogue() -> SystemCatalogue:
    """Works for both editable and regular installs; never guesses a checkout path."""
    return SystemCatalogue(load_definitions(system_source_directory()))
