"""Update distance counts versions in the selected public release channel."""

from mp_crm.api.release_notice import release_summary

PUBLISHED = [
    {"tag_name": "v0.1.0-alpha.9", "prerelease": True},
    {"tag_name": "v0.1.0-alpha.10", "prerelease": True},
    {"tag_name": "v0.1.0-alpha.10", "prerelease": True},
    {"tag_name": "v0.1.0-alpha.11", "prerelease": True, "draft": True},
    {"tag_name": "v0.1.0", "prerelease": True},
    {"tag_name": "v0.2.0", "prerelease": True},
    {"tag_name": "v1.1.0", "prerelease": False},
    {"tag_name": "v1.2.0", "prerelease": True},
    {"tag_name": "v1.2.0-rc.2", "prerelease": True},
    {"tag_name": "v1.02.0", "prerelease": False},
]


def test_preview_and_release_channels_do_not_count_each_other() -> None:
    assert release_summary("0.1.0-alpha.8", PUBLISHED) == {
        "installed": "0.1.0-alpha.8",
        "latest": "1.2.0-rc.2",
        "behind": 3,
        "channel": "preview",
    }
    assert release_summary("0.1.0", PUBLISHED) == {
        "installed": "0.1.0",
        "latest": "0.2.0",
        "behind": 1,
        "channel": "beta",
    }
    assert release_summary("1.0.0", PUBLISHED) == {
        "installed": "1.0.0",
        "latest": "1.1.0",
        "behind": 1,
        "channel": "stable",
    }


def test_current_and_unavailable_release_information_remain_distinct() -> None:
    assert release_summary("1.1.0", PUBLISHED)["behind"] == 0
    assert release_summary("1.1.0", None)["behind"] is None
