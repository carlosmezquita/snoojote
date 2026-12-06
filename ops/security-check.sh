#!/usr/bin/env bash
# Root-owned entry point; executed without sudo by the restricted SSH account.
# Report labels and counts only; never read secrets, logs, or private keys.
set -Eeuo pipefail
export PATH=/usr/bin:/bin
problems=0
attention() { echo "ATTENTION: $*"; problems=$((problems + 1)); }
expect() { if ! "$@"; then attention "$*"; fi; }
units=(snoojote)
repo=/opt/snoojote
marker=$repo/.git/snoojote-link-guard-enabled
if [[ -e "$marker" ]] || systemctl is-enabled --quiet snoojote-link-guard || systemctl is-active --quiet snoojote-link-guard; then
    units+=(snoojote-link-guard)
    [[ -f "$marker" ]] || attention 'Standby deployment marker missing'
    ref=$(cat "$repo/.git/snoojote-link-guard-ref" 2>/dev/null || true)
    pulse=$repo/data/link-guard.ready
    age=$(( $(date +%s) - $(stat -c %Y "$pulse" 2>/dev/null || echo 0) ))
    # Documentation-only deployments advance HEAD without rotating the standby.
    if [[ ! "$ref" =~ ^[a-f0-9]{40}$ || ! -f "$pulse" || -L "$pulse" || $(cat "$pulse") != "$ref" ]] ||
        ! git -C "$repo" merge-base --is-ancestor "$ref" HEAD ||
        ! git -C "$repo" diff --quiet "$ref" HEAD -- . ':(exclude)README.md' ':(exclude,glob)docs/**/*.md'; then
        attention 'Standby release does not match deployed code'
    fi
    (( age >= 0 && age < 12 )) || attention 'Standby heartbeat is stale'
fi
declare -A starts
for unit in "${units[@]}"; do
    expect systemctl is-active --quiet "$unit"
    expect systemctl is-enabled --quiet "$unit"
    starts[$unit]=$(systemctl show "$unit" -p InvocationID --value)
    properties=$(systemctl show "$unit" -p User,Restart,Result,NoNewPrivileges,ProtectSystem,ProtectHome,PrivateTmp,PrivateDevices,ProtectKernelTunables,ProtectKernelModules,ProtectControlGroups,RestrictSUIDSGID,RestrictNamespaces,CapabilityBoundingSet,ReadWritePaths,RestrictAddressFamilies)
    for required in User=snoojote Restart=always Result=success NoNewPrivileges=yes ProtectSystem=strict \
        ProtectHome=yes PrivateTmp=yes PrivateDevices=yes ProtectKernelTunables=yes ProtectKernelModules=yes \
        ProtectControlGroups=yes RestrictSUIDSGID=yes RestrictNamespaces=yes CapabilityBoundingSet= \
        'ReadWritePaths=/opt/snoojote/data /opt/snoojote/logs' 'RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX'; do
        grep -Fxq "$required" <<< "$properties" || attention "$unit policy changed: ${required%%=*}"
    done
done
expect systemctl is-enabled --quiet apt-daily.timer
expect systemctl is-enabled --quiet apt-daily-upgrade.timer
[[ "$(systemctl show apt-daily-upgrade.service -p Result --value)" == success ]] || attention 'Last OS security update job failed'
for file in /opt/snoojote/.env /opt/snoojote/config/bot.config.json; do
    [[ "$(stat -c '%U:%a' "$file")" == snoojote:600 ]] || attention 'Runtime configuration permissions changed'
done
for file in /usr/local/lib/snoojote/{bun,deploy-gateway,deploy,build-release,monitor-gateway,security-check} \
    /etc/systemd/system/snoojote-{build,register}.service \
    /etc/ssh/authorized_keys/{snoojote,snoojote-monitor} \
    /etc/ssh/sshd_config.d/80-snoojote.conf /etc/sudoers.d; do
    [[ "$(stat -c %U "$file")" == root ]] || attention 'Security infrastructure ownership changed'
    [[ ! -w "$file" ]] || attention 'Deployment account can edit security infrastructure'
done
[[ "$(systemctl show snoojote-build -p User --value)" == snoojote-build ]] || attention 'Unexpected build account'
for unit in snoojote-build snoojote-register; do
    [[ "$(systemctl show "$unit" -p NoNewPrivileges --value)" == yes ]] || attention 'Deployment sandbox privilege restriction changed'
    [[ "$(systemctl show "$unit" -p ProtectSystem --value)" == strict ]] || attention 'Deployment sandbox filesystem restriction changed'
done
if sudo -n /usr/bin/true >/dev/null 2>&1; then attention 'Deployment account has excessive sudo access'; fi
[[ -z "$(id -nG | tr ' ' '\n' | grep -E '^(sudo|adm|lxd|docker)$' || true)" ]] || attention 'Deployment account belongs to an administrative group'
apt_settings=$(apt-config dump)
grep -q '^Unattended-Upgrade::Automatic-Reboot "false";' <<< "$apt_settings" || attention 'Manual reboot policy changed'
grep -q '^APT::Periodic::Unattended-Upgrade "1";' <<< "$apt_settings" || attention 'Automatic security updates disabled'
if [[ -e /var/run/reboot-required ]]; then attention 'VPS reboot required; schedule supervised maintenance'; fi
stamp=/var/lib/apt/periodic/update-success-stamp
if [[ ! -f "$stamp" ]] || (( $(date +%s) - $(stat -c %Y "$stamp") > 172800 )); then
    attention 'Package security metadata is more than 48 hours old'
fi
counts=$(/usr/lib/update-notifier/apt-check 2>&1)
if [[ "$counts" =~ ^([0-9]+)\;([0-9]+)$ ]]; then
    echo "Pending OS updates: ${BASH_REMATCH[1]}; standard security updates: ${BASH_REMATCH[2]}"
    (( BASH_REMATCH[2] == 0 )) || attention 'OS security patches are still pending'
else
    attention 'Could not determine pending OS security updates'
fi
usage=$(df --output=pcent / | tail -n 1 | tr -dc '0-9')
(( usage < 85 )) || attention 'Root disk is at least 85 percent full'
for unit in "${units[@]}"; do
    [[ -n "${starts[$unit]}" && "$(systemctl show "$unit" -p InvocationID --value)" == "${starts[$unit]}" ]] ||
        attention "$unit restarted during the health check"
done
if (( problems > 0 )); then
    echo "$problems finding(s) need attention. No services or settings were changed."
    exit 1
fi
echo 'VPS security checks passed. No services or settings were changed.'
