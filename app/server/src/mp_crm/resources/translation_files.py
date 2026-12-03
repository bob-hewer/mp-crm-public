"""Map logical UI translations to the same functional files as factory labels."""

from pathlib import Path

from mp_crm.core.configuration.errors import ConfigurationInvalidError
from mp_crm.core.configuration.translation_parameters import (
    translation_area,
    translation_areas,
)
from mp_crm.core.contracts.value_shapes import is_string_object


def split_translations(files: dict[Path, object]) -> dict[Path, object]:
    result = files.copy()
    for path, value in files.items():
        if path.parts[:1] != ("i18n",):
            continue
        if not is_string_object(value):
            raise ConfigurationInvalidError
        sections: dict[Path, dict[str, object]] = {path: {}}
        for key, text in value.items():
            dest = path.parent / translation_area(key)
            sections.setdefault(dest, {})[key.removeprefix("ui.")] = text
        result.update(sections)
    return result


def collect_translations(
    files: dict[Path, object], *, check_area: bool = True
) -> dict[Path, object]:
    result: dict[Path, object] = {}
    locales: dict[Path, dict[str, object]] = {}
    for path, value in files.items():
        if path.parts[:1] != ("i18n",):
            result[path] = value
            continue
        if not path.parts[2:] or not is_string_object(value):
            message = f"{path.as_posix()}: expected an object of UI translations"
            raise ConfigurationInvalidError(message)
        locale = Path(*path.parts[:2])
        area_path = path.relative_to(locale)
        if check_area and area_path not in translation_areas():
            message = f"{path.as_posix()}: unknown translation area"
            raise ConfigurationInvalidError(message)
        common = locale / "common.json"
        entries = locales.setdefault(common, {})
        for key, text in value.items():
            logical = key if key.startswith("ui.") else "ui." + key
            area = translation_area(logical)
            if check_area and path != locale / area:
                message = f"{path.as_posix()}: {logical} belongs to {area.as_posix()}"
                raise ConfigurationInvalidError(message)
            if logical in entries:
                message = f"{path.as_posix()}: duplicate translation {logical}"
                raise ConfigurationInvalidError(message)
            entries[logical] = text
    result.update(locales)
    return result
