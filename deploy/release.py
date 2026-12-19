"""Discover public releases and verify the deployment assets used by install and update."""

import argparse
import hashlib
import io
import json
import os
import re
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

REPOSITORY = "bob-hewer/mp-crm-public"
API = f"https://api.github.com/repos/{REPOSITORY}"
VERSION = re.compile(
    r"(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(alpha|beta|rc)\.([1-9]\d*))?",
    re.ASCII,
)
DIGEST = r"sha256:[0-9a-f]{64}"
PINNED_COMPOSE_VERSION = "0.1.0-alpha.3"
VOLUME_RELEASES = {PINNED_COMPOSE_VERSION, "0.1.0-alpha.4"}
IMAGE_VARIABLES = "${MP_CRM_IMAGE_REPOSITORY}:${MP_CRM_IMAGE_TAG}"
DATA_LAYOUT_FILES = {"deploy/migrate-data.py", "deploy/go-production/compose.yaml"}
REQUIRED = {
    "LICENSE",
    "compose.yaml",
    ".env.example",
    "deploy/INSTALL.md",
    "deploy/go-backup.py",
    "deploy/go-dev/start-postgres.sh",
    "deploy/go-dev/start-redis.sh",
    "deploy/go-dev/10-crm-owner.sql",
    "scripts/dev/test-up.sh",
    "scripts/dev/test-down.sh",
    "deploy/release.json",
    "deploy/release.py",
}
REQUIRED_SETTINGS = {
    "COMPOSE_PROJECT_NAME", "DB_NAME", "DB_USER", "DB_PASSWORD",
    "REDIS_PASSWORD", "MP_CRM_HOST", "HTTP_TRUSTED_ORIGIN",
}


def message(english: str, russian: str) -> str:
    return russian if os.environ.get("INSTALL_LANGUAGE") == "ru" else english


def version_key(version):
    match = VERSION.fullmatch(version)
    if not match:
        raise ValueError(
            message(
                f"Invalid MP CRM version: {version}",
                f"Недопустимая версия MP CRM: {version}",
            )
        )
    major, minor, patch, stage, iteration = match.groups()
    return (
        int(major),
        int(minor),
        int(patch),
        ("alpha", "beta", "rc", None).index(stage),
        int(iteration or 0),
    )


def versions(releases):
    found = {}
    for release in releases:
        tag = release["tag_name"]
        version = tag.removeprefix("v")
        if (
            release["draft"]
            or not release["published_at"]
            or tag == version
            or not VERSION.fullmatch(version)
        ):
            continue
        key = version_key(version)
        channel = "preview" if key[3] < 3 else "beta" if key[0] == 0 else "stable"
        if release["prerelease"] == (channel != "stable"):
            found[version] = channel
    return sorted(found.items(), key=lambda pair: version_key(pair[0]), reverse=True)


def download(url):
    return subprocess.check_output(
        [
            "curl",
            "--fail",
            "--silent",
            "--show-error",
            "--location",
            "--proto",
            "=https",
            "--proto-redir",
            "=https",
            "--connect-timeout",
            "10",
            "--max-time",
            "120",
            "--max-filesize",
            str(16 << 20),
            "--retry",
            "2",
            url,
        ]
    )


def published():
    # Older archives use the same asset names but a different installer.
    protocol_floor = version_key(PINNED_COMPOSE_VERSION)
    releases = []
    page = 1
    while True:
        batch = json.loads(download(f"{API}/releases?per_page=100&page={page}"))
        if not isinstance(batch, list):
            raise TypeError(
                message(
                    "Invalid response from GitHub Releases",
                    "Некорректный ответ GitHub Releases",
                )
            )
        for release in batch:
            version = release["tag_name"].removeprefix("v")
            if not VERSION.fullmatch(version) or version_key(version) < protocol_floor:
                continue
            name = archive_name(version)
            files = {
                asset["name"]
                for asset in release.get("assets", [])
                if re.fullmatch(DIGEST, asset.get("digest") or "")
            }
            if {"release-artifact.json", name, name + ".sha256"} <= files:
                releases.append(release)
        if len(batch) < 100:
            return versions(releases)
        page += 1


def archive_name(version):
    return f"mp-crm-{version}-deployment.tar.gz"


def fetch_assets(version, directory):
    tag = f"v{version}"
    release = json.loads(download(f"{API}/releases/tags/{tag}"))
    if release["tag_name"] != tag or version not in dict(versions([release])):
        raise ValueError(
            message(f"Release {tag} is unavailable", f"Релиз {tag} недоступен")
        )
    assets = {asset["name"]: asset for asset in release["assets"]}
    name = archive_name(version)
    for filename in (name, f"{name}.sha256", "release-artifact.json"):
        asset = assets.get(filename)
        if not asset or not re.fullmatch(DIGEST, asset.get("digest") or ""):
            raise ValueError(
                message(
                    f"Release {tag} has no verified {filename} asset",
                    f"В релизе {tag} отсутствует проверенный файл {filename}",
                )
            )
        url = f"https://github.com/{REPOSITORY}/releases/download/{tag}/{filename}"
        data = download(url)
        if checksum(data) != asset["digest"]:
            raise ValueError(
                message(
                    f"GitHub asset digest mismatch: {filename}",
                    f"Контрольная сумма файла {filename} отличается от опубликованной в GitHub",
                )
            )
        (directory / filename).write_bytes(data)


def checksum(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


def image_settings(repository, tag):
    return {"MP_CRM_IMAGE_REPOSITORY": repository, "MP_CRM_IMAGE_TAG": tag}


def unpack(version, assets, destination, allow_local):
    # Alpha.3 embedded the digest in Compose and had no update helper.
    pinned = version == PINNED_COMPOSE_VERSION
    required = REQUIRED if pinned else REQUIRED | {"deploy/crm.sh"}
    allowed = required if pinned else required | DATA_LAYOUT_FILES
    name = archive_name(version)
    metadata = json.loads((assets / "release-artifact.json").read_bytes())
    image = metadata["candidate"]
    digest = metadata["digest"]
    repository, _, image_digest = image.rpartition("@")
    local_repository = allow_local and re.fullmatch(
        r"localhost:[1-9][0-9]{0,4}/mp-crm", repository
    )
    if (
        metadata["version"] != version
        or not re.fullmatch("[a-f0-9]{40}", metadata["commit"])
        or not re.fullmatch(DIGEST, digest)
        or image_digest != digest
        or (repository != f"ghcr.io/{REPOSITORY}" and not local_repository)
    ):
        raise ValueError(
            message(
                "Release evidence does not match the requested version and image",
                "Сведения о релизе не соответствуют выбранной версии и образу",
            )
        )
    archive = (assets / name).read_bytes()
    actual = checksum(archive)
    if (
        metadata["deployment"] != {"name": name, "checksum": actual}
        or (assets / f"{name}.sha256").read_bytes()
        != f"{actual[7:]}  {name}\n".encode()
    ):
        raise ValueError(
            message(
                "Deployment archive checksum mismatch",
                "Контрольная сумма архива установки не совпадает",
            )
        )

    # Stage regular operational files in a private directory. Neither operator
    # settings nor existing installation paths may be overwritten by an archive.
    destination.mkdir(mode=0o700, exist_ok=True)
    if destination.is_symlink() or any(destination.iterdir()):
        raise ValueError(
            message(
                "Release staging requires an empty directory",
                "Для подготовки релиза нужен пустой каталог",
            )
        )
    with tempfile.TemporaryDirectory(dir=destination.parent) as temp:
        stage = Path(temp)
        members = set()
        size = 0
        with tarfile.open(fileobj=io.BytesIO(archive), mode="r:gz") as package:
            for member in package:
                path = member.name
                if (
                    not member.isfile()
                    or path in members
                    or path not in allowed
                ):
                    raise ValueError(
                        message(
                            "Unexpected deployment archive entry",
                            "В архиве установки обнаружен недопустимый файл",
                        )
                    )
                members.add(path)
                size += member.size
                if size > 16 << 20:
                    raise ValueError(
                        message(
                            "Deployment archive exceeds the operational file size limit",
                            "Архив установки превышает допустимый размер",
                        )
                    )
                target = stage / path
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(package.extractfile(member).read())
                # The bind-mounted SQL runs under the container's postgres uid.
                if path == "deploy/go-dev/10-crm-owner.sql":
                    target.chmod(0o644)
                else:
                    target.chmod(0o700 if path.endswith(".sh") else 0o600)
        # A local test archive may already have the new layout before the
        # next version bump. Never accept a partially updated file set.
        legacy = version in VOLUME_RELEASES and not members.intersection(DATA_LAYOUT_FILES)
        if members != (required if legacy else allowed):
            raise ValueError(
                message(
                    "This release lacks the required management files",
                    "В релизе отсутствуют необходимые файлы управления",
                )
            )
        manifest = {"version": version, "commit": metadata["commit"], "image": image}
        if json.loads((stage / "deploy/release.json").read_bytes()) != manifest:
            raise ValueError(
                message(
                    "Packaged deployment identity differs from release evidence",
                    "Манифест установки отличается от опубликованных сведений о релизе",
                )
            )
        template = [
            line for line in (stage / ".env.example").read_text().splitlines()
            if line and not line.startswith("#")
        ]
        expected = dict.fromkeys(REQUIRED_SETTINGS, "")
        if not pinned:
            expected.update(image_settings(repository, version))
        if sorted(template) != sorted(f"{key}={value}" for key, value in expected.items()):
            raise ValueError(
                message(
                    "Production template must match the release image and required blank settings",
                    "Шаблон должен соответствовать образу релиза и содержать обязательные пустые настройки",
                )
            )
        compose = (stage / "compose.yaml").read_bytes()
        lines = compose.decode().splitlines()
        pins = [line for line in lines if line.startswith("x-crm-image:")]
        if legacy:
            anchor = image if pinned else IMAGE_VARIABLES
            valid = pins == ["x-crm-image: &crm-image " + anchor] and lines.count("    image: *crm-image") == 3
        else:
            valid = (
                not pins
                and lines.count("    image: " + IMAGE_VARIABLES) == 4
                and compose == (stage / "deploy/go-production/compose.yaml").read_bytes()
            )
        if not valid:
            raise ValueError(
                message(
                    "Production Compose must select the verified image",
                    "В Compose требуется проверенный образ поставки",
                )
            )
        # A same-filesystem replacement also leaves the destination empty on interruption.
        os.replace(stage, destination)
    return image


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("list")
    for mode in ("fetch", "unpack"):
        command = sub.add_parser(mode)
        command.add_argument("version")
        if mode == "unpack":
            command.add_argument("assets", type=Path)
        command.add_argument("destination", type=Path)
    args = parser.parse_args()
    if args.command == "list":
        for version, channel in published():
            print(version, channel, sep="\t")
        return
    version = args.version.removeprefix("v")
    version_key(version)
    if args.command == "unpack":
        print(unpack(version, args.assets, args.destination, allow_local=True))
    else:
        with tempfile.TemporaryDirectory() as temp:
            assets = Path(temp)
            fetch_assets(version, assets)
            print(unpack(version, assets, args.destination, allow_local=False))


if __name__ == "__main__":
    try:
        main()
    except (
        OSError,
        ValueError,
        KeyError,
        TypeError,
        tarfile.TarError,
        subprocess.SubprocessError,
    ) as error:
        sys.exit(
            message(
                f"Release installation failed: {error}",
                f"Ошибка установки релиза: {error}",
            )
        )
