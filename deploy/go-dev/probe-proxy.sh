#!/bin/sh
# The session route rejects anonymous callers even before IAM is installed.
# This checks Caddy, Go and the web router without issuing credentials.
set -eu
# Keep only the status code. Headers and response bodies do not belong in logs.
code=$(wget -S -O /dev/null -T 2 -t 1 --header "Host: ${MP_CRM_HOST:-localhost}" \
    "http://${1:?missing proxy host}:${2:-80}/api/web/iam/session" 2>&1 |
    awk '$1 ~ /^HTTP\/[0-9.]+$/ && $2 ~ /^[0-9][0-9][0-9]$/ { code=$2 } END { print code }')
if [ "$code" != 401 ]; then
    echo "Expected HTTP 401, got ${code:-no HTTP response}."
    exit 1
fi
