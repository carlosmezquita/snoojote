#!/usr/bin/env bash
# Installed outside the checkout; used as the deployment key's forced SSH command.
set -Eeuo pipefail
umask 077
export PATH=/usr/bin:/bin
sha=${SSH_ORIGINAL_COMMAND:-}
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo 'Expected a commit SHA'; exit 1; }
cd /opt/snoojote
exec 9>.git/snoojote-deploy.lock
flock -w 600 9
git fetch origin main
# Ignore superseded workflow runs instead of deploying an older commit.
if [[ "$sha" != "$(git rev-parse origin/main)" ]]; then
    echo 'Skipped: main has moved since this deployment was queued.'
    exit 0
fi
if [[ "$sha" == "$(git rev-parse HEAD)" ]]; then exit 0; fi
exec /usr/local/lib/snoojote/deploy "$sha"
