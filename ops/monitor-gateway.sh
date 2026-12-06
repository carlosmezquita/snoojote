#!/usr/bin/env bash
set -Eeuo pipefail
export PATH=/usr/bin:/bin
umask 077
[[ ${SSH_ORIGINAL_COMMAND:-} == security-check ]] || exit 64
# Keep permission and group checks under the actual deployment identity.
exec /usr/bin/sudo -n -H -u snoojote -- /usr/local/lib/snoojote/security-check
