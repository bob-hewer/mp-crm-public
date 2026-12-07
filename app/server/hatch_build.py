"""Package centralized metadata without a second authoring source."""

from pathlib import Path
from typing import cast

from hatchling.builders.hooks.plugin.interface import BuildHookInterface


class CustomBuildHook(BuildHookInterface):
    def initialize(self, version: str, build_data: dict[str, object]) -> None:
        root = Path(self.root)
        source = root.parent / "resources" / "server" / "metadata" / "system"
        # Extracted sdist uses its own generated copy, never a checkout fallback
        # at application runtime.
        if not source.is_dir():
            source = root / "_packaged_system_metadata"
        if not source.is_dir() or any(
            not (source / "objects" / name / "definition.json").is_file()
            for name in ("User", "Group", "Role")
        ):
            message = "Required system metadata is missing from the build input"
            raise FileNotFoundError(message)
        translations = root.parent / "resources" / "client" / "i18n"
        if not translations.is_dir():
            translations = root / "_packaged_system_i18n"
        if not all(
            (translations / locale / "common.json").is_file() for locale in ("en", "ru")
        ):
            message = "Required system translations are missing from the build input"
            raise FileNotFoundError(message)
        calculations = root.parent / "resources" / "client" / "calculations"
        if not calculations.is_dir():
            calculations = root / "_packaged_excel_calculations"
        resource_dirs = {
            "system_metadata": source,
            "system_i18n": translations,
            "excel_calculations": calculations,
        }
        included = cast("dict[str, str]", build_data.setdefault("force_include", {}))
        for name, directory in resource_dirs.items():
            target = (
                f"mp_crm/_{name}"
                if self.target_name == "wheel"
                else f"_packaged_{name}"
            )
            included[str(directory)] = target
        if self.target_name == "wheel" and version == "editable":
            editable = cast(
                "dict[str, str]",
                build_data.setdefault("force_include_editable", {}),
            )
            editable.update(included)
