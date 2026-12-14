#!/usr/bin/env bash
# Package exactly the executable that served the clean installation.
set -euo pipefail

if [[ $# != 2 || ! $1 =~ ^[0-9a-f]{40}$ || -z $2 ]]; then
    echo 'Usage: build-go-preview.sh COMMIT_SHA NEW_OUTPUT_DIRECTORY' >&2
    exit 2
fi
revision=$1
mkdir -- "$2"
out=$(cd -- "$2" && pwd -P)
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.."
image="mpcrm-go:preview-$revision"
if docker image inspect "$image" >/dev/null 2>&1; then
    echo "Refusing to replace existing image $image" >&2
    exit 1
fi

tmp=$(mktemp -d)
cleanup() {
    local status=$?
    trap - EXIT
    trap '' INT TERM
    if [[ -s $tmp/image.id ]] && [[ $(docker image inspect -f '{{.Id}}' "$image") == "$(cat "$tmp/image.id")" ]]; then
        docker image rm "$image" >/dev/null || status=1
    fi
    rm -rf -- "$tmp"
    exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

docker build --platform linux/amd64 --target go-production --iidfile "$tmp/image.id" \
    --build-arg REVISION="$revision" -t "$image" .
[[ $(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$image") == "$revision" ]]

docker run --network none --rm --entrypoint cat "$image" /usr/local/bin/mpcrm >"$tmp/mpcrm"
chmod 755 "$tmp/mpcrm"
[[ $("$tmp/mpcrm" version) == "mpcrm version preview-$revision" ]]
cp LICENSE "$tmp/"
tools=(deploy/go-backup.py deploy/go-dev/start-redis.sh scripts/dev/test-up.sh)
cp --parents "${tools[@]}" "$tmp"
tar -C "$tmp" -czf "$out/mpcrm-linux-amd64.tar.gz" mpcrm LICENSE "${tools[@]}"
mkdir "$tmp/check"
tar -C "$tmp/check" -xzf "$out/mpcrm-linux-amd64.tar.gz"
python3 -I "$tmp/check/deploy/go-backup.py" --help >/dev/null
test -r "$tmp/check/deploy/go-dev/start-redis.sh"
test -r "$tmp/check/scripts/dev/test-up.sh"
bash scripts/ci/test-go-production.sh "$image" --backup-cli "$tmp/check/deploy/go-backup.py"
docker image save "$image" | gzip -1 >"$out/mpcrm-go-image-linux-amd64.tar.gz"
cd "$out"
sha256sum mpcrm*.tar.gz >SHA256SUMS
sha256sum -c SHA256SUMS
