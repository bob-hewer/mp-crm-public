import pytest

from mp_crm.core.identity.errors import IdentitySchemaError
from mp_crm.core.product_version import product_version, version_parts


def test_python_version_has_canonical_release_spelling() -> None:
    assert product_version("0.1.0a1") == "0.1.0-alpha.1"
    assert product_version("0.1.0b2") == "0.1.0-beta.2"
    assert product_version("0.1.0rc3") == "0.1.0-rc.3"
    assert product_version("0.1.0") == "0.1.0"


def test_release_versions_compare_by_numeric_precedence() -> None:
    versions = [
        "0.1.0-alpha.2",
        "0.1.0-alpha.10",
        "0.1.0-beta.1",
        "0.1.0-rc.1",
        "0.1.0",
    ]
    scrambled = [versions[index] for index in (3, 0, 4, 1, 2)]
    assert sorted(scrambled, key=version_parts) == versions
    assert version_parts("0.1.0a2") == version_parts("0.1.0-alpha.2")


@pytest.mark.parametrize("value", ["01.1.0", "0.1.0-alpha.0", "0.1.0.dev1", "v0.1.0"])
def test_rejects_versions_outside_product_versioning_policy(value: str) -> None:
    with pytest.raises(IdentitySchemaError):
        version_parts(value)
