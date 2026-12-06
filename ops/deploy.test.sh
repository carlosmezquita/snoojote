#!/usr/bin/env bash
# Exercise deployment failure/recovery without SSH, systemd, or a real database.
set -Eeuo pipefail
source_dir=$(cd "$(dirname "$0")" && pwd)
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
trap 'cat "$fixture/output"; cat "$fixture/calls"; echo "FAIL: ${SCENARIO:-setup} at line $LINENO"' ERR
mkdir -p "$fixture/bin" "$fixture/app" "$fixture/home" "$fixture/exchange/input" "$fixture/exchange/output" "$fixture/tmp"
export PATH="$fixture/bin:$PATH" HOME="$fixture/home" FIXTURE="$fixture"
export OLD_SHA=1111111111111111111111111111111111111111
export NEW_SHA=2222222222222222222222222222222222222222
export TMPDIR="$fixture/tmp"
for script in deploy build-release; do
    sed -e "s|cd /opt/snoojote|cd $fixture/app|" \
        -e "s|/var/lib/snoojote-build|$fixture/exchange|g" \
        -e "s|/usr/local/lib/snoojote/bun|$fixture/bin/bun|g" \
        -e "s|/usr/bin/node-gyp|$fixture/bin/node-gyp|g" \
        -e "s|export PATH=/usr/bin:/bin|export PATH=$fixture/bin:/usr/bin:/bin|" \
        "$source_dir/$script.sh" > "$fixture/$script.sh"
done
cat > "$fixture/bin/mock" <<'MOCK'
#!/usr/bin/env bash
set -eu
name=$(basename "$0")
echo "$name $*" >> "$FIXTURE/calls"
case "$name" in
    git)
        case "$1" in
            rev-parse) cat "$FIXTURE/revision" ;;
            status) [[ ${SCENARIO:-} != dirty ]] || echo ' M src/index.ts' ;;
            archive) tar -cf - --files-from /dev/null ;;
            get-tar-commit-id)
                if [[ "$SCENARIO" == wrong_sha ]]; then echo "$OLD_SHA"; else echo "$NEW_SHA"; fi ;;
            diff) if [[ "$*" == *"exclude"* ]]; then [[ "$SCENARIO" == docs ]]; exit; fi
                [[ ${SCENARIO:-} != schema ]] ;;
            checkout) echo "$3" > "$FIXTURE/revision" ;;
        esac ;;
    systemctl)
        [[ "$*" == 'show snoojote-'*'.service -p LoadState --value' ]]
        if [[ "$SCENARIO" == missing_unit ]]; then echo not-found; else echo loaded; fi ;;
    sudo)
        if [[ "$2" == -l ]]; then
            [[ "$3 $4" == '/usr/bin/systemctl start' && "$5" =~ ^snoojote-(build|register)\.service$ ]]
            [[ "$SCENARIO" != missing_sudo ]]
            exit
        fi
        if [[ "$2" == /usr/bin/systemctl ]]; then
            [[ "$3" == start && "$#" == 4 ]]
            case "$4" in
                snoojote-build.service)
                    [[ "$(cat "$FIXTURE/service")" == running ]]
                    bash "$FIXTURE/build-release.sh"
                    if [[ "$SCENARIO" == stale ]]; then echo "$NEW_SHA snoojote-release.00000000" > "$FIXTURE/exchange/output/ready"; fi
                    if [[ "$SCENARIO" == bad_output ]]; then ln -s /etc/passwd "$FIXTURE/exchange/output/node_modules/escape"; fi ;;
                snoojote-register.service)
                    [[ "$(cat "$FIXTURE/revision")" == "$NEW_SHA" && -f "$FIXTURE/app/node_modules/prepared" ]]
                    [[ "$SCENARIO" != commands ]] ;;
                *) exit 1 ;;
            esac
            exit
        fi
        case "$3" in
            stop) echo stopped > "$FIXTURE/service" ;;
            start)
                echo running > "$FIXTURE/service"
                if [[ ${SCENARIO:-} != startup || $(cat "$FIXTURE/revision") == "$OLD_SHA" ]]; then
                    echo 'Bot logged in' >> "$FIXTURE/app/logs/combined.log"
                fi ;;
            is-active) [[ $(cat "$FIXTURE/service") == running ]] ;;
        esac ;;
    node-gyp)
        [[ "$PWD" == */release/node_modules/canvas ]]
        if [[ "$*" == 'configure --nodedir=/usr' ]]; then
            mkdir -p build
            echo 'LIBS := -lnode -lcairo' > build/canvas.target.mk
            exit 0
        fi
        [[ "$*" == 'build --nodedir=/usr --jobs=1' ]]
        grep -Fxq 'LIBS :=  -lcairo' build/canvas.target.mk
        [[ "$SCENARIO" != native ]]
        mkdir -p build/Release
        echo binary > build/Release/canvas.node ;;
    bun)
        if [[ "$1" == install ]]; then
            [[ "$(cat "$FIXTURE/service")" == running && "$PWD" == */release ]]
            [[ "$*" == 'install --frozen-lockfile --ignore-scripts' ]]
            [[ "$SCENARIO" != install ]] || exit 1
            mkdir -p node_modules/canvas
            touch node_modules/prepared
            if [[ "$SCENARIO" == escape ]]; then ln -s /etc/passwd node_modules/escape; fi
        fi
        if [[ "$1" == test ]]; then
            [[ "$(cat "$FIXTURE/service")" == running && "$PWD" == */release ]]
            [[ "$SCENARIO" != captcha ]] || exit 1
        fi
        [[ "$1" == test || "$1" == install ]] ;;
    sqlite3)
        if [[ "$1" == -cmd ]]; then
            if [[ "$4" == SELECT* ]]; then
                if [[ "$SCENARIO" == guard_drain ]]; then echo 1; else echo 0; fi
            fi
            exit 0
        fi
        backup=${2#.backup }
        backup=${backup#\'}
        backup=${backup%\'}
        : > "$backup" ;;
    sleep)
        if [[ "$SCENARIO" == guard_success || "$SCENARIO" == guard_startup || "$SCENARIO" == guard_drain ]]; then
            touch "$FIXTURE/app/data/link-guard.ready"
        fi
        if [[ "$SCENARIO" == guard_success && -f "$FIXTURE/app/.git/snoojote-link-guard-ref" ]]; then
            cp "$FIXTURE/app/.git/snoojote-link-guard-ref" "$FIXTURE/app/data/link-guard.ready"
        fi ;;
esac
MOCK
chmod +x "$fixture/bin/mock"
for command in git sudo systemctl bun node-gyp sqlite3 sleep; do ln -s mock "$fixture/bin/$command"; done

for scenario in success docs dirty schema missing_unit missing_sudo wrong_sha install native captcha escape bad_output stale startup commands guard_offline guard_success guard_startup guard_drain; do
    export SCENARIO=$scenario
    mkdir -p "$fixture/app/.git" "$fixture/app/config" "$fixture/app/data" "$fixture/app/logs"
    mkdir -p "$fixture/app/node_modules"
    rm -f "$fixture/app/node_modules/prepared"
    touch "$fixture/app/node_modules/original"
    touch "$fixture/app/.env" "$fixture/app/config/bot.config.json" "$fixture/app/data/database.sqlite"
    echo 'Old Bot logged in' > "$fixture/app/logs/combined.log"
    echo "$OLD_SHA" > "$fixture/revision"
    echo running > "$fixture/service"
    : > "$fixture/calls"
    if [[ "$scenario" == guard_* ]]; then
        touch "$fixture/app/.git/snoojote-link-guard-enabled"
        echo "$OLD_SHA" > "$fixture/app/data/link-guard.ready"
        touch -t 200001010000 "$fixture/app/data/link-guard.ready"
    fi
    result=0
    bash "$fixture/deploy.sh" "$NEW_SHA" > "$fixture/output" 2>&1 || result=$?
    if [[ "$scenario" == docs ]]; then
        [[ "$result" == 0 && $(cat "$fixture/revision") == "$NEW_SHA" ]]
        if grep -Eq 'systemctl stop|bun install|snoojote-register.service' "$fixture/calls"; then exit 1; fi
    elif [[ "$scenario" == guard_startup ]]; then
        [[ "$result" != 0 && $(cat "$fixture/revision") == "$NEW_SHA" ]]
        grep -q 'Primary remains online' "$fixture/output"
        [[ $(grep -c 'systemctl stop' "$fixture/calls") == 1 ]]
    elif [[ "$scenario" == success || "$scenario" == guard_success ]]; then
        [[ -f "$fixture/app/node_modules/prepared" && ! -e "$fixture/app/node_modules/original" ]]
        grep -Fxq 'sudo -n /usr/bin/systemctl start snoojote-register.service' "$fixture/calls"
        grep -Fxq 'node-gyp build --nodedir=/usr --jobs=1' "$fixture/calls"
        [[ "$result" == 0 && $(cat "$fixture/revision") == "$NEW_SHA" ]]
        grep -q "Deployed $NEW_SHA" "$fixture/output"
    else
        [[ "$result" != 0 && $(cat "$fixture/revision") == "$OLD_SHA" ]]
        [[ -f "$fixture/app/node_modules/original" && ! -e "$fixture/app/node_modules/prepared" ]]
        if [[ "$scenario" != startup && "$scenario" != commands ]]; then
            if grep -q 'systemctl stop' "$fixture/calls"; then exit 1; fi
            if [[ "$scenario" == captcha ]]; then
                grep -Fxq 'bun test ./test/captchaRendering.test.ts' "$fixture/calls"
            fi
        else
            grep -q 'Previous code restored' "$fixture/output"
        fi
    fi
    [[ $(cat "$fixture/service") == running ]]
    [[ ! -e "$fixture/exchange/input/request" && ! -e "$fixture/exchange/input/source.tar" ]]
    echo "PASS: $scenario"
done
[[ -z "$(find "$HOME/snoojote-backups" -type f ! -perm 600 -print)" ]]
echo 'PASS: database backups are owner-only'

# Invalid SSH input must fail before fetching or evaluating any repository code.
sed "s|cd /opt/snoojote|cd $fixture/app|" "$source_dir/deploy-gateway.sh" > "$fixture/gateway.sh"
for input in '' main "$NEW_SHA;id" "$NEW_SHA extra" 'security-check' 'security-check;id' 'security-check extra'; do
    : > "$fixture/calls"
    result=0
    SSH_ORIGINAL_COMMAND="$input" bash "$fixture/gateway.sh" > "$fixture/output" 2>&1 || result=$?
    [[ "$result" != 0 ]]
    grep -q 'Expected a commit SHA' "$fixture/output"
    ! grep -q '^git ' "$fixture/calls"
done
echo 'PASS: SSH gateway rejects branch names and shell injection'
sed "s|exec /usr/bin/sudo .*|echo check-only|" "$source_dir/monitor-gateway.sh" > "$fixture/monitor.sh"
for input in '' main "$NEW_SHA" 'security-check;id' 'security-check extra'; do
    if SSH_ORIGINAL_COMMAND="$input" bash "$fixture/monitor.sh"; then exit 1; fi
done
[[ $(SSH_ORIGINAL_COMMAND=security-check bash "$fixture/monitor.sh") == check-only ]]
echo 'PASS: monitoring accepts only the status check'
