# Production operations

## Production VPS and systemd setup

Use the checkout at `/opt/snoojote` and the root-owned runtime at
`/usr/local/lib/snoojote/bun`. Set `TOKEN` and optional `GROQ_API_KEY` in
`.env`. Copy `config/bot.config.example.json` to `config/bot.config.json` and
replace the placeholder application, guild, channel and role IDs. Enable the
Server Members, Message Content and Presence intents in the Discord developer
portal. Position the bot role above the roles it manages. In production, use
the isolated registration unit and run the gateways under systemd.

### Deployment credentials and bootstrap

GitHub uses a dedicated Ed25519 key, stored as `VPS_DEPLOY_KEY` in the `production`
environment, which permits only the `main` branch. It is not a repository-wide
secret. Its root-owned `/etc/ssh/authorized_keys/snoojote` entry uses:

```text
restrict,command="/usr/local/lib/snoojote/deploy-gateway" ssh-ed25519 PUBLIC_KEY snoojote-production-actions
```

The forced command accepts a full SHA matching current `origin/main` and runs
the root-owned `/usr/local/lib/snoojote/deploy`. It cannot open a shell or forward
ports. The SSH daemon independently forces the same gateway for this account.
The dedicated account is not in `sudo`, `lxd`, or other administrative groups.
Its sudoers rule permits the exact bot start, stop and status commands and
starting the fixed build and registration units.
It fetches the public repository over HTTPS and holds no personal GitHub key.
Existing personal SSH keys are not reused.

Follow the [isolated deployment installation guide](../ops/INSTALL-HARDENING.md).
Provision monitoring separately before switching the deployment gateway.

Store the verified VPS SSH host-key entries in `VPS_KNOWN_HOSTS` and the VPS address
in the production environment variable `VPS_HOST`. The workflow requires strict host checking.
The `production` GitHub environment should allow `main` and have no required
reviewers for unattended deployment. Only the alerts job needs the Discord
security webhook. Keep the bot token on the VPS. Changes to installed scripts
and units require an administrator to review and reinstall the corresponding files.

The bot service has `NoNewPrivileges=true`, an empty capability set, a private
temporary directory, and a read-only filesystem except for its data and logs.
It cannot use the deployment account's sudo permissions, edit code or SSH
configuration, or access the administrator's home directory. Secrets and new
backups use owner-only permissions. The SSH gateway is root-owned.

The deployment workflow accepts successful pushes to this repository's `main`
only. It does not check out PR code, download PR artifacts, or restore shared
caches. Fork pull requests run the unprivileged quality workflow without
production secrets. Quality actions are pinned to commit SHAs, and checkout
does not persist its GitHub token. Repository secret scanning and push protection
are enabled. Main requires a pull request, resolved review conversations and
the up-to-date GitHub Actions `Quality gate` check. Deletion and force pushes
are blocked. With one maintainer the ruleset requires zero independent approvals.

Repository write access remains a production trust boundary: code you merge to
`main` and its dependencies can access the bot token and its data. The sandbox
limits host access; it does not make malicious merged code safe. No manual approval
is required for normal deployments.

Install the reviewed unit from ops/snoojote.service. Validate ops/snoojote.sudoers with visudo -cf and ops/snoojote.sshd.conf with sshd -t before reloading the corresponding configuration.

## Deployment gateway and rollback

The [deployment workflow](../.github/workflows/deploy.yml) accepts a successful Quality run for a push to main. The [gateway](../ops/deploy-gateway.sh) verifies the tested SHA and dispatches the [release script](../ops/deploy.sh).

The server fetches `main` and ignores superseded deployment runs. A server lock
and GitHub concurrency prevent overlapping deployments. The deployer refuses
tracked local edits, non-forward upgrades, missing runtime configuration, and
unreviewed schema changes before stopping the bot.

Changes limited to `README.md` and Markdown files under `docs/` advance the checkout without restarting or registering commands. For other changes the deployer archives the tested revision. The isolated builder installs the locked dependencies with scripts disabled, compiles Canvas from source and tests CAPTCHA rendering while the current bot serves traffic. Preparation failures leave the running release in place.

After preparation, it creates a consistent SQLite backup in `/var/lib/snoojote/snoojote-backups`, stops the service, checks out the tested commit, swaps dependency directories, restarts,
and waits up to 60 seconds for a fresh `Bot logged in` message. It then registers
slash commands. A restart causes brief downtime and clears in-memory sessions.
The checkout is intentionally detached at the deployed SHA. Deployment never runs
`git clean`, replaces `.env` or `config/bot.config.json`, or restores the live
database automatically.

On cutover failure, it restores the previous checkout and dependency directory and attempts to restart the service.
The Actions run stays failed even if recovery succeeds. If command registration
partially succeeded before failing, rerun `sudo systemctl start snoojote-register.service` from the recovered
checkout to restore the previous command definitions. Check backup disk usage
periodically; backups are retained until you remove them.

To redeploy, rerun Quality for current main. To roll back code, revert the release on main. Inspect the service with systemctl status snoojote and the application log at /opt/snoojote/logs/error.log.

## Security maintenance

### Dependency checks and updates

Bun waits 72 hours before resolving new releases. Frozen installs preserve
already locked versions. For lockfile PRs, Quality runs the base revision's
checker before install. New versions need npm timestamps and matching registry
integrity. Changes to previously trusted digests require manual investigation.
Keep the explicit lifecycle allowlist under review when updating native packages.

GitHub's **Security monitoring** workflow audits the locked dependencies every
day at 07:17 UTC and can also run manually from Actions. It installs with
`--ignore-scripts` and has no production credentials in the dependency audit job.
New moderate-or-higher advisories fail the check, including vulnerabilities
published after the last code deployment. The normal Quality workflow also
audits every push and PR before production deployment.

Dependabot security updates are enabled. Dependabot opens assigned update PRs
for known vulnerabilities and checks Bun dependencies and pinned GitHub Actions
every Monday at 08:00 Canary time. Routine minor/patch dependency updates are
grouped; major updates remain separate. PRs run the full quality gate. Updates
are not merged automatically: after a reviewed update reaches `main`, the normal
checked deployment runs. A test pass cannot prove a dependency is trustworthy.

### VPS checks

The daily workflow uses `VPS_MONITOR_KEY` for the separate `snoojote-monitor`
SSH account. Its root-owned gateway accepts only `security-check` and delegates
to `/usr/local/lib/snoojote/security-check`, running as the unprivileged bot
account. The monitoring script never opens secrets or private keys, changes
configuration, installs packages, restarts services, or reboots the server.

Checks cover the bot and update timers, selected service sandbox settings,
secret-file permissions, security infrastructure ownership, administrative
groups and excessive sudo permissions, automatic reboot policy, stale APT
metadata, pending standard security updates, pending reboots, and disk capacity.
These checks are a baseline, not a complete vulnerability or intrusion scan.

### Alerts

Failed checks send an alert to the Discord channel configured as `channels.alerts`
in the bot's runtime configuration. The message includes component results, VPS
findings when available, and a link to the workflow run. Passing checks are silent.
Identical VPS findings are grouped while dependency checks pass. Discord receives
another alert when findings change or recur after a passing check. Dependency
failures and VPS failures without a finding still alert on each run. The workflow
caches only a fingerprint. If GitHub evicts the cache, the next failure alerts again.

GitHub sends these alerts directly through a channel-scoped Discord webhook,
even if the bot or VPS is offline. The webhook URL is stored only in the `production`
environment secret `DISCORD_SECURITY_WEBHOOK`; the bot token stays on the VPS.
The notification job has no repository write permissions and cannot mention
everyone or roles. Webhook creation/rotation is performed by an administrator
using Discord's channel integrations or the bot's channel-webhook permission.
Treat the webhook URL as a secret: it grants posting access to the alerts channel.

There are no Codex reminders or automatic security-issue assignments. Dependabot
still opens update PRs. GitHub's own workflow and PR notifications follow the
account's GitHub notification settings. Pinned Bun runtime and manually pinned
overrides still require advisory review and supervised updates; the dependency
audit does not scan the OS or the Bun executable for every possible vulnerability.

### OS security patches and manual reboots

The VPS already runs Ubuntu unattended security updates daily. The drop-in
`ops/99-snoojote-security-updates.conf` explicitly sets
`Unattended-Upgrade::Automatic-Reboot "false"`. The needrestart drop-in excludes
Snoojote from automatically selected restarts after OS package updates.

Reboots stay manual, including when the security monitor reports a pending
reboot. Patches that need a reboot or process restart are not fully active until
that maintenance happens. Schedule supervised maintenance and verify the bot's
Discord login afterward. The monitoring workflows do not deploy or restart code;
ordinary code deployments and crash recovery retain their existing behavior.
Pinned Bun/runtime upgrades also remain supervised maintenance.

### Installing monitoring configuration changes

As the VPS administrator, install reviewed versions of these files:

```bash
sudo install -o root -g root -m 755 ops/security-check.sh /usr/local/lib/snoojote/security-check
sudo install -d -o root -g root -m 0755 /var/empty/snoojote-monitor
getent passwd snoojote-monitor >/dev/null || sudo useradd --system --user-group --no-create-home --home-dir /var/empty/snoojote-monitor --shell /bin/sh snoojote-monitor
sudo install -o root -g root -m 0755 ops/monitor-gateway.sh /usr/local/lib/snoojote/monitor-gateway
sudo visudo -cf ops/snoojote-monitor.sudoers
sudo install -o root -g root -m 0440 ops/snoojote-monitor.sudoers /etc/sudoers.d/snoojote-monitor
sudo visudo -c
sudo install -m 644 ops/99-snoojote-security-updates.conf /etc/apt/apt.conf.d/99-snoojote-security-updates
sudo install -m 644 ops/60-snoojote-needrestart.conf /etc/needrestart/conf.d/60-snoojote.conf
sudo -H -u snoojote /usr/local/lib/snoojote/security-check
```

Generate a dedicated Ed25519 monitoring key on the administrator's device.
Store its private half only in the production environment's `VPS_MONITOR_KEY`.
Install its public half as a root-owned, mode 0644 file at
`/etc/ssh/authorized_keys/snoojote-monitor`, prefixed with
`restrict,command="/usr/local/lib/snoojote/monitor-gateway"`. Install
`ops/snoojote.sshd.conf` as `/etc/ssh/sshd_config.d/80-snoojote.conf`.
Keep an administrator session open, run `sudo sshd -t` before reloading SSH,
then verify the new login succeeds only for `security-check`. Other requests
must return status 64. The monitor can run just the checker with no arguments
as the deployment user. Never substitute the deployment key if monitoring fails.

The check exits nonzero for anything needing attention. After resolving a finding,
run **Security monitoring** manually to verify it. A successful check sends no message.

## Database migrations and cutover recovery

The `drizzle/` folder contains SQL migrations and `meta/` contains Drizzle's schema snapshots
and migration journal. The application database is `data/database.sqlite`.

### Applying Schema Changes

Stop the bot and back up the database before changing its schema. With WAL mode, use SQLite’s
backup API/CLI or stop cleanly and confirm the WAL is checkpointed; copying only the main file
while uncheckpointed WAL data remains is not a complete backup. Run one bot process per
database; the Discord workflows and recovery workers assume that deployment model.

```bash
bun install --frozen-lockfile
bun run check
```

Choose the upgrade command that matches the existing database:

| Database setup                                               | Command                                              |
| ------------------------------------------------------------ | ---------------------------------------------------- |
| Created using `drizzle-kit push` (the previous instructions) | `bunx drizzle-kit push`; review the proposed changes |
| Already tracked by Drizzle's migration journal               | `bunx drizzle-kit migrate`                           |
| New database                                                 | `bunx drizzle-kit migrate`                           |

Do not replay the full SQL migration history over an existing unjournaled schema.
After upgrading, smoke-test purchases, verification, voice rewards, and ticket creation/closure
in a staging guild before production. Local tests fake Discord and do not verify live permissions.

### Correctness and Recovery Update

Migration `0010_correctness_recovery.sql` adds the purchase journal, a unique index limiting each
user to one pending purchase, and nullable ticket context fields. Existing balances, inventory,
and tickets are preserved.

#### Pending Purchases

A balance debit and its pending purchase record commit together. Inventory and completed status,
and refunds and refunded status, also commit together. Failed delivery removes a newly granted
role before refunding; roles owned before the purchase are retained.

Unconfirmed compensation stays pending and blocks another purchase for that user. Recovery runs
at startup and every minute: it completes inventory when the role is present, refunds when it
is absent, and completes inventory for non-role purchases. Unresolved records retain `last_error`
and produce logs with their purchase ID.

Restore the missing permissions or database access and let recovery retry. Do not manually refund
while leaving a purchase pending, or manually change roles involved in a pending purchase.

#### Incomplete Tickets and Verification

Manual challenges require a staff initiator with both Moderate Members and Kick
Members, sufficient role hierarchy, and a nonstaff target the bot can kick.
The journal binds the initiator to their guild membership. Before a manual
kick the bot checks that membership and the current permissions again.
Legacy pending challenges without an initiator marker require moderator
review before any expulsion. Automatic challenges are explicitly marked.

A creating ticket reserves capacity before Discord channel creation. Its channel topic contains
`snoojote-ticket:<record ID>` so recovery can locate the channel if the create response is lost.
Failed cleanup retains `creation_failed` state and capacity until deletion is confirmed. Recovery
runs at startup and every five minutes. Preserve the topic marker while creation is pending.

Transcripts paginate history with an 8 MiB / 10,000-message export budget. Failed or oversized
exports preserve the ticket for manual export; closure and deletion require an available archive
channel. Discord attachment limits can still reject an upload. Migration 0013 journals verification per guild membership. Pending challenges resume with their original attempt count and deadline. Completion clears the stored answer. On startup the bot fetches current members and channels, verifies eligible joins since the last checkpoint, and repairs suspect-role denies on new channels. Recovery requires member intent, role management and channel management permissions. A failed sweep is retried every 30 seconds. On the first rollout the scan looks back one minute and adopts existing eligible suspect-role members.

### Runtime Invariants Update

Migration `0011_runtime_invariants.sql` normalizes legacy text inventory timestamps to Unix seconds,
adds indexes for answered-ticket history, and requires currency balances to be nonnegative safe
integers. It drops the obsolete economy/shop lock tables; coordination now uses synchronous SQLite
transactions and the purchase journal. It does not discard balances, inventory, or ticket history.

The balance constraint deliberately fails an upgrade if legacy balances are invalid. Investigate
and repair those records on a backup before retrying; do not silently reset user balances. Test the
upgrade against a copy of the production database first. Existing `drizzle-kit push` databases should
review the generated table-rebuild plan and normalize text `user_inventory.acquired_at` values to
Unix seconds before changing that column; the SQL migration performs this conversion for journaled
databases.

After applying a reviewed schema release, write its full commit SHA to /opt/snoojote/.git/snoojote-schema-ref, then rerun Quality. Upgrade the root-owned Bun runtime separately.

For a legacy bot cutover, preserve its config, storage, transcripts, secrets and supervisor settings. Stop the old process before starting its replacement. Import supported streak exports from data/streaks.json with bun src/scripts/importStreaks.ts. Keep the original ticket history, economy and archives accessible separately. Register commands with bun run deploy and verify a ticket lifecycle, balances and known streaks in Discord. If cutover fails, stop the new service, restore the previous configuration and command registrations, and restart the old process.

## Feature runbooks

- `/ticket wait` is the private, admin-only forecast for a **new** ticket's first staff response.
  Use `details:true` for presence, sample counts and model factors. It replaces both
  `/admin ticket-availability` and `/ticket waitdebug`; after updating the bot, run `bun run deploy`
  to replace the registered subcommands. Old registered commands redirect during the transition.
  Presence is a proxy, and missing history/roles or incomplete membership are reported explicitly.
  The displayed queue and staff snapshot are the ones used for that forecast. Running the command
  does not create a ticket or record a forecast for historical evaluation.
- Spam forms accept up to three optional PNG/JPEG/WebP/GIF screenshots (8 MiB combined). The bot
  validates image signatures and posts uploads in a separate message after the private opening
  embed; source modal URLs expire.
  Reports can still be submitted without images, with further evidence attached in the ticket.
  At most two file-transfer jobs run at once; excess submissions receive a retry message.
- Ticket closure/deletion requires a successful transcript archive in a different text channel in the
  same guild that explicitly denies `ViewChannel` to `@everyone`. Only the configured ticket staff
  roles and the bot member can have explicit viewing grants. Administrator permissions still apply.
  Check the archive with `bun src/scripts/verifyArchive.ts` before changing access. Full transcripts
  stay in the archive. Closing or reopening preserves revoked requester access.
  Migration `0019_ticket_archive_receipts.sql` stores a SHA-256 fingerprint and Discord
  message and file IDs for each closed ticket. Deletion reuses the archive after checking
  that the transcript and all evidence still exist and the ticket history is unchanged.
  The bot ignores its own unedited close notice and expiring attachment signatures.
  Changed history, a missing archive file, direct deletion or a legacy ticket without a
  receipt requires a fresh export. Temporary archive read failures preserve the ticket.
  Reopening clears the receipt. Closing again creates a new archive.
  Archives include embeds (opening form answers and the announced estimate), message/author IDs,
  and actual attachment files copied to archive messages. The transcript maps each original file
  to its archive message, so retrieval does not depend on an expired CDN link. Older
  text-only archives cannot recover omitted embeds after channel deletion. Exports stop at 8 MiB or
  10,000 messages, with at most 20 attachments, 8 MiB per file and 32 MiB of files per archive.
  Oversized tickets or failed file copies remain available for retry/manual export. A failed archive
  may leave partial copies in the archive channel; the final transcript marks a completed export.
  Discord deletion failures preserve a retryable record. Discord retention is not an external backup.
- Both gateways track voice sessions. A move, leave or voice quest collection commits earned minutes,
  balance changes and quest progress with the session cursor. Startup resumes matching sessions.
  A 15-second checkpoint records confirmed presence. After a gap longer than 45 seconds without
  confirmation, recovery pays through the last observation and starts timing again. Offline moves
  and departures have no reliable historical timestamp. Currency caps use the Madrid earning date.
- Streaks use configured channels and meaningful messages of at least ten characters. Daily quest
  rollover uses Madrid dates; claiming retains a rolling 24-hour cooldown.
- Scheduled sends use a local in-flight guard and Discord nonces to reduce duplicate retries.
  Discord delivery and local persistence do not form one atomic transaction; inspect channel history
  after ambiguous delivery failures before manually replaying a post.
- SQLite uses the version bundled by the pinned Bun runtime. Keep it patched; on macOS, check
  the actual SQLite version because Bun may use the system library.
- User IDs, balances, ticket metadata, and scheduled-post state persist in SQLite. Restrict transcript
  channel access and set a retention policy. AI requests send the selected reply-chain context to Groq.
- Logs rotate by size. Control verbosity and retention with `LOG_LEVEL`, `LOG_MAX_FILE_SIZE_BYTES`,
  and `LOG_MAX_FILES`. Bot/API secrets are redacted from formatted logs.

### Shared limits and cleanup

Both gateway processes share SQLite admission records. The default
`tickets.maxCreationsPerHour` allows five creation attempts per requester and
guild in a rolling hour. Closing or deleting a ticket and rolling back an
unsuccessful Discord call do not refund an attempt. Requests rejected at the
open-ticket limit do not consume another attempt.

`ai.dailyRequests` defaults to 100 across both processes and resets at midnight
UTC. A value of zero pauses new requests. The budget counts admissions, including
failed requests, and leaves provider billing settings unchanged. Masked Markdown
links in model replies display their destination. Logs omit invite codes, raw
exception text, stack traces and arbitrary metadata. Use the event label,
allowed counters, error code and HTTP status to investigate failures.

Finished gateway requests and reward receipts expire in bounded batches every
five minutes. Inputs older than seven days are rejected before claiming work.
Receipts cover the entire replay window plus clock skew, and rewards also retain
the configured cooldown. Unfinished gateway work is never pruned by age.

Privacy changes queue a fresh check of published starboard entries. Revoking
public access retracts affected posts. Temporary Discord failures retry. Failed
CAPTCHA setup and transient member lookup failures retry without restarting.

The root-owned security check verifies effective sandbox settings, restart
policy and stability on both active services. The standby heartbeat must be
less than 12 seconds old and match the deployed code, allowing documentation-only
updates. Reinstall the reviewed `ops/security-check.sh` at
`/usr/local/lib/snoojote/security-check` as root with mode 0755 when it changes.
The monitoring workflow reports the negotiated SSH algorithm only. Keep strict
host key checks and verify client compatibility before restricting algorithms.

### Link-spam moderation during deployments

The main bot and the independently supervised `snoojote-link-guard.service` share migration 0014. The guard also observes member joins and channel creation in the configured guild. It journals eligible joins, assigns the suspect role and repairs new channel denies. The primary normally creates automatic CAPTCHA challenges and drains pending joins every 30 seconds. Both listeners can answer CAPTCHA interactions from the verification journal. The standby loads the same command and component handlers; periodic content schedulers run on the primary. Both receivers check the same exemptions and URL allowlist. SQLite records one decision per Discord message ID and counts eligible messages in a fixed 60-second member/guild window. The fourth message owns the ban for that window. The guard normally gives the main process 750 ms to perform the recorded actions, then checks the shared journal.

Each deletion, ban, DM and alert is claimed separately. Recovery can repeat an idempotent deletion and checks Discord for an ambiguous ban. An absent ambiguous ban or an unissued ban older than five minutes requires moderator review. Inspect `SELECT message_id,guild_id,user_id FROM link_spam_events WHERE done=2` and the moderation logs before acting. A claimed DM or audit message may be lost if a sender crashes; recovery never blindly resends it. Both gateways check content edits using the Discord edit time and keep one decision per message ID. All link receipts expire after seven days, including unresolved cases. Review those cases before expiry. Late replays outside the window are ignored. The journal stores IDs and counts without message bodies.

Install the reviewed unit from `ops/snoojote-link-guard.service` as a system unit after migrating SQLite. For observation, set `LINK_GUARD_MODE=shadow` in a systemd drop-in. Shadow mode compares message counts after a full window of warm-up and sends no moderation requests. Remove the override to enable enforcement, restart the guard, and verify a fresh `data/link-guard.ready` and the `Link guard ready` entry in its journal. As the deploy account, write the deployed SHA to `.git/snoojote-link-guard-ref` and create `.git/snoojote-link-guard-enabled` only once the enforcing guard is ready.

For code releases the deployer verifies the guard heartbeat before stopping the main bot. The guard keeps its Gateway session during the cutover. After the main bot logs in and registers commands, the deployer requests the new guard revision and waits for its heartbeat. The main bot serves during that rotation. A failed primary startup rolls back while the guard is still serving. If only guard rotation fails, the deployment reports failure and keeps the healthy primary online. Inspect the guard journal, restore the service, then verify a fresh heartbeat matching the deployed SHA. Both processes depend on the same VPS and database.

### Commands and community events across restarts

Migration 0018 adds shared dispatch receipts. A command, component or modal interaction ID has a single handler. The deployer routes new work to the standby, waits up to 120 seconds for accepted work to finish, then restarts the primary. After login and command registration it drains the standby before rotating it. If work cannot drain in time, the deployer reports failure. An ordinary systemd restart also drains accepted work on SIGTERM. Both units allow 135 seconds for shutdown. Concurrent actions on the same protected ticket, purchase or verification session receive a busy response. Pending purchase confirmations are bound to user, guild, quoted price and the original 60-second deadline.

Both gateways observe AI mentions, verified welcomes, invite changes, joins and first staff replies. Shared claims prevent duplicate replies. Changed starboard messages go into a SQLite queue; the primary fetches current reactions and rechecks source and destination privacy before publishing. The queue retries failed reads and rechecks mapped sources at startup. A null destination message ID records an interrupted publication. Recovery needs View Channel and Read Message History in the starboard channel to find the bot-authored post by its source-ID footer before sending again. Invite counts persist across restarts; attribution records an observed candidate only when a known invite advances once. Simultaneous joins, deleted invites and events missed by both connections can leave attribution unknown.

Receipts represent a single delivery attempt. After an unexpected process death, an ambiguous external action is not blindly replayed. A member may need to retry an interrupted command. Both listeners use the same VPS and database.

### Message rewards and streaks during deployments

The enforcing standby also consumes member messages for rewards and streaks. Migration 0015 records a unique receipt per eligible message. Its transaction includes cooldown consumption, capped currency, daily quest progress, streak check-in, any freeze consumption and milestone bonus. Both listeners use the Discord creation time. Streaks require `spaincraft` (case insensitive, with a few common typos accepted) in the dedicated streaks channel. Streak days start at 14:00 Europe/Madrid and use the configured grace period (36 hours in the example). Economy caps and quests use the Madrid calendar day. Receipts retain IDs and timestamps without message bodies. Reactions, quest replies and streak announcements are best effort after commit. A message missed by both Gateway sessions cannot be recovered from a receipt.

Both listeners record ticket requester departures and rejoins. Migration 0017 keeps the Discord membership join time on each ticket so replaying an older removal cannot undo a newer return. A removal ends an unanswered initial wait at observation time. If the newer membership arrives first on an existing ticket, it supplies the first evidence of that interruption. A return restores current availability and preserves the original outcome. For uncached removals the bot checks current guild membership before applying the observation.

### First staff replies after downtime

On startup the bot reads open, eligible ticket channels in chronological pages until it finds the first surviving staff reply or reaches the startup cutoff. It uses the Discord message timestamp and excludes bots and the requester. A concurrent live reply can be superseded by an earlier recovered message without duplicating the response-time sample. Closed tickets and competing initial-wait outcomes are preserved. Historical role assignments and deleted messages cannot be reconstructed. A failed channel read is logged with its ticket ID; check View Channel and Read Message History permissions.

### Forecast telemetry

`bun run tickets:backtest-wait` reports initial-wait outcomes separately from forecast errors,
grouped by model version. Errors measure the wait remaining from forecast issuance for answered
initial waits only. Pending tickets are observed up to the export cutoff; requester closures,
staff closures, deletion without a reply, and observed requester unavailability are competing
outcomes, not response samples. `per-staff-capacity-v3` corrects response eligibility and counts
other pending ticket creations in the unanswered queue. It retains the v2 heuristic, which is not
a validated service-level promise or a calibrated prediction interval.

`bun run tickets:export-wait` writes a new CSV under the ignored, owner-only
`exports/` directory and prints its path. It exports raw UTC timestamps, correctly scaled
millisecond durations, outcome provenance, and all saved forecasts, including tickets without a
forecast. Keep this operational export private. Legacy outcomes use available timestamps only;
a deleted status or unknown user does not establish when or why someone left. New outcome fields
are immutable for the initial wait, so reopening or returning cannot relabel a cancellation as a
successful initial response. Follow-up waits in reopened tickets need separate episode tracking.
Known legacy closure boundaries are retained before reopening or deletion; earlier lost episodes
cannot be reconstructed from the current ticket row.
Gateway member removals mean leave/kick/ban and are recorded at observation time. Events missed
while the bot is offline are not reconstructed. Apply migration `0012` before starting this version.
