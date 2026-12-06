# Installing the isolated deployer

Run the following from a reviewed release as the VPS administrator. Pause
deployments while replacing host files. Leave both Discord services running.
Back up existing host policy outside the checkout and keep an administrator
session open until the SSH and sudo checks succeed. Coordinate the monitoring
account cutover in the operations runbook before replacing the SSH gateway.

## Prepare the builder

The builder has no login, deployment privileges or access to live configuration.
Use the distribution's matching Node.js, headers and node-gyp packages. Check
that the root-owned Bun binary matches `packageManager` in the release.

```bash
sudo apt-get install --no-install-recommends build-essential pkg-config python3 nodejs libnode-dev node-gyp libcairo2-dev libpango1.0-dev libjpeg-dev libgif-dev librsvg2-dev
test -x /usr/bin/node-gyp && test -r /usr/include/node/node.h
/usr/local/lib/snoojote/bun --version
getent passwd snoojote-build >/dev/null || sudo useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin snoojote-build
sudo usermod -aG snoojote-build snoojote
sudo install -d -o root -g snoojote-build -m 0750 /var/lib/snoojote-build
sudo install -d -o snoojote -g snoojote-build -m 2750 /var/lib/snoojote-build/input
sudo install -d -o snoojote-build -g snoojote-build -m 0750 /var/lib/snoojote-build/output
sudo -H -u snoojote-build bash -ec 'cd /var/lib/snoojote-build/input; ls -A >/dev/null; [[ ! -w . && ! -r /opt/snoojote/.env ]]'
sudo -H -u snoojote bash -ec 'cd /var/lib/snoojote-build/output; ls -A >/dev/null; [[ ! -w . ]]'
```

Use a fresh SSH login for the new group membership. The input directory's
setgid bit gives the builder read access to the archive and request. The
builder writes only to its own output and private temporary space. Keep the
checkout and runtime home at mode 0700 and keep the builder out of the
`snoojote` group. Budget enough disk for temporary sources, build output,
the staged dependency copy, the previous release and the SQLite backup.

## Install the fixed entry points

Keep all executable files and their parent directories root-owned and
unwritable by either service user. Reinstall these files after reviewing
changes to the deployment protocol. A normal checkout never updates them.

```bash
sudo install -o root -g root -m 0755 ops/build-release.sh /usr/local/lib/snoojote/build-release
sudo install -o root -g root -m 0755 ops/deploy.sh /usr/local/lib/snoojote/deploy
sudo install -o root -g root -m 0644 ops/snoojote-build.service ops/snoojote-register.service /etc/systemd/system/
sudo systemd-analyze verify /etc/systemd/system/snoojote-{build,register}.service
sudo systemctl daemon-reload
sudo visudo -cf ops/snoojote.sudoers
sudo install -o root -g root -m 0440 ops/snoojote.sudoers /etc/sudoers.d/snoojote
sudo visudo -c
sudo -u snoojote sudo -n -l /usr/bin/systemctl start snoojote-build.service
sudo -u snoojote sudo -n -l /usr/bin/systemctl start snoojote-register.service
sudo -u snoojote sudo -n -l /usr/bin/systemctl restart snoojote-build.service && echo 'STOP: unexpected sudo privilege'
sudo -u snoojote-build sudo -n -l /usr/bin/systemctl start snoojote && echo 'STOP: unexpected builder privilege'
```

The first two sudo checks must succeed. The last two must be denied. Do not
enable either oneshot at boot. Install the new forced command last, after
the monitoring identity is independent and the checks above pass.

```bash
sudo install -o root -g root -m 0755 ops/deploy-gateway.sh /usr/local/lib/snoojote/deploy-gateway
```

## Validate the cutover

Run `bash ops/deploy.test.sh` in an isolated development checkout. On a
staging host, deploy a reviewed code revision through the gateway and inspect
`journalctl -u snoojote-build -u snoojote-register`. Verify the single-job
source build uses local Node headers, the CAPTCHA renders without system
fonts, and registration completes after primary login. The builder still
needs registry access for locked tarballs. A failed build, missing unit,
stale request or unreadable artifact must leave the old service online.
Registration failure after cutover restores the old checkout and modules.
Inspect Discord command state after an ambiguous REST failure before retrying
registration on the restored revision.

If provisioning fails, keep deployments paused, leave the current bot
running and repair the host prerequisites. Never fall back to running
package scripts, tests or command registration in the deployment shell.
