#!/bin/sh
# The session route rejects anonymous callers even before IAM is installed.
# This checks Caddy, Go and the web router without issuing credentials.
set -eu
wget -S -O /dev/null -T 2 -t 1 --header "Host: ${MP_CRM_HOST:-localhost}" \
    "http://${1:?missing proxy host}:80/api/web/iam/session" 2>&1 |
    grep -Eq '^[[:space:]]*HTTP/[0-9.]+ 401( |$)'
