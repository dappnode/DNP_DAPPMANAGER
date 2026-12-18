#!/bin/bash
# Runs INSIDE a disposable Debian 11 root, as root. See run.sh and bootstrap.sh.
# Exercises hostScripts/os_upgrade.sh for real: it rewrites the apt sources and upgrades
# that root to the next Debian release. There is no systemd, kernel or reboot here:
# those are covered by the QEMU test.
set -u
SCRIPT=/os_upgrade.sh
STATUS_FILE=/usr/src/dappnode/logs/os_upgrade.status
LOG_FILE=/usr/src/dappnode/logs/os_upgrade.log
TARGET_FILE=/var/lib/dappnode/os-upgrade/target
export OS_UPGRADE_NO_REBOOT=true
pass=0
fail=0

expect() { # description, actual, expected
    if [ "$2" = "$3" ]; then
        pass=$((pass + 1))
        printf 'PASS  %s\n' "$1"
    else
        fail=$((fail + 1))
        printf 'FAIL  %s: got "%s", wanted "%s"\n' "$1" "$2" "$3"
    fi
}
# shellcheck disable=SC1091
codename() { (. /etc/os-release && echo "$VERSION_CODENAME"); }
field() { sed -n "s/.*\"$1\": \"\([^\"]*\)\".*/\1/p"; } # reads one field of a flat json from stdin
sources_sum() { cat /etc/apt/sources.list /etc/apt/sources.list.d/* 2>/dev/null | md5sum | cut -d' ' -f1; }
finish() {
    echo
    echo "RESULT: $pass passed, $fail failed"
    [ "$fail" -eq 0 ] || { echo "--- last log lines"; tail -n 25 "$LOG_FILE" 2>/dev/null; }
    [ "$fail" -eq 0 ]
    exit $?
}

# Make the container look like a Dappnode host of that release
prepare_host() {
    install -m 0755 -d /etc/apt/keyrings
    curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian $(codename) stable" >/etc/apt/sources.list.d/docker.list
    apt-get update -qq >/dev/null
    apt-get install -y -qq docker-compose-plugin >/dev/null 2>&1
    dpkg-query -W docker-compose-plugin >/dev/null 2>&1 || {
        echo "Could not prepare the test host: docker-compose-plugin did not install"
        exit 3
    }
    # Like on old installs, where apt considers the compose plugin no longer needed
    apt-mark auto docker-compose-plugin >/dev/null
    # Old installs: firmware in non-free, and the install media still listed
    sed -i -E 's/^(deb .*) main$/\1 main contrib non-free/' /etc/apt/sources.list
    echo "deb cdrom:[Debian GNU/Linux _Install_]/ $(codename) main" >>/etc/apt/sources.list
}

# Docker as the old Dappnode ISOs left it: Debian's engine and docker-compose, next to
# Docker's own plugins
install_old_iso_docker() {
    # From the release itself: its security repository no longer has every package
    apt-get install -y -qq -t "$(codename)" --no-install-recommends docker.io docker-compose >/dev/null 2>&1
    apt-get install -y -qq docker-buildx-plugin >/dev/null 2>&1
    apt-mark auto docker-buildx-plugin >/dev/null
    for package in docker.io docker-compose docker-buildx-plugin; do
        dpkg-query -W "$package" >/dev/null 2>&1 || {
            echo "Could not prepare the test host: $package did not install"
            exit 3
        }
    done
}

is_installed() {
    dpkg-query -W -f='${Status}' "$1" 2>/dev/null | grep -q "ok installed" && echo yes || echo no
}

case "${1:-}" in
upgrade-twice)
    prepare_host
    install_old_iso_docker
    expect "starts on bullseye" "$(codename)" bullseye

    check=$(bash $SCRIPT --check)
    echo "      check: $check"
    expect "check: os" "$(echo "$check" | field os)" debian
    expect "check: current release" "$(echo "$check" | field currentName)" "Debian 11 (bullseye)"
    expect "check: target is the next release only" "$(echo "$check" | field targetCodename)" bookworm
    expect "check: nothing to resume" "$(echo "$check" | field resumeTarget)" ""
    expect "check: docker installed through apt" "$(echo "$check" | field isDockerInstalledThroughApt)" true
    expect "check: dpkg healthy" "$(echo "$check" | field isDpkgHealthy)" true
    expect "check: no held packages" "$(echo "$check" | field heldPackages)" ""
    expect "check: target repository reachable" "$(echo "$check" | field canReachTargetRepo)" true
    expect "check: no third party sources" "$(echo "$check" | field thirdPartySources)" 0
    expect "status before any upgrade" "$(bash $SCRIPT --status | field state)" none

    bash $SCRIPT --upgrade
    expect "11 -> 12: exit code" "$?" 0
    expect "11 -> 12: release" "$(codename)" bookworm
    status=$(bash $SCRIPT --status)
    echo "      status: $status"
    expect "11 -> 12: status state" "$(echo "$status" | field state)" success
    expect "11 -> 12: status from" "$(echo "$status" | field from)" bullseye
    expect "11 -> 12: status to" "$(echo "$status" | field to)" bookworm
    expect "11 -> 12: status message" "$(echo "$status" | field message)" "Upgraded to Debian 12 (bookworm)"
    expect "11 -> 12: resume marker removed" "$([ -e $TARGET_FILE ] && echo present || echo absent)" absent
    expect "11 -> 12: no bullseye left in sources" "$(grep -rc bullseye /etc/apt/sources.list /etc/apt/sources.list.d | awk -F: '{s+=$2} END {print s}')" 0
    expect "11 -> 12: docker repository switched" "$(grep -c 'debian bookworm stable' /etc/apt/sources.list.d/docker.list)" 1
    expect "11 -> 12: docker package kept and from the new release" "$(dpkg-query -W -f='${Version}' docker-compose-plugin | grep -c bookworm)" 1
    expect "11 -> 12: debian's docker-compose left alone" "$(dpkg-query -W -f='${Version}' docker-compose | grep -c '^1\.')" 1
    expect "11 -> 12: docker compose answers" "$(docker compose version >/dev/null 2>&1 && echo ok)" ok
    expect "11 -> 12: firmware component added" "$(grep -cE '^deb .*debian\.org.* non-free non-free-firmware' /etc/apt/sources.list)" 3
    expect "11 -> 12: install media disabled" "$(grep -c '^# deb cdrom:' /etc/apt/sources.list)" 1
    expect "11 -> 12: packages fully installed" "$(dpkg --audit | wc -l)" 0
    expect "11 -> 12: apt works on the new release" "$(apt-get update >/dev/null 2>&1 && echo ok)" ok

    check=$(bash $SCRIPT --check)
    expect "after 12: target is trixie" "$(echo "$check" | field targetCodename)" trixie

    bash $SCRIPT --upgrade
    expect "12 -> 13: exit code" "$?" 0
    expect "12 -> 13: release" "$(codename)" trixie
    status=$(bash $SCRIPT --status)
    expect "12 -> 13: status state" "$(echo "$status" | field state)" success
    expect "12 -> 13: status from" "$(echo "$status" | field from)" bookworm
    expect "12 -> 13: docker package kept and from the new release" "$(dpkg-query -W -f='${Version}' docker-compose-plugin | grep -c trixie)" 1
    # Debian 13 has its own compose and buildx, which clash with Docker's plugins
    expect "12 -> 13: docker's buildx plugin kept" "$(is_installed docker-buildx-plugin)" yes
    expect "12 -> 13: debian's docker-compose removed" "$(is_installed docker-compose)" no
    expect "12 -> 13: debian's docker-buildx not installed" "$(is_installed docker-buildx)" no
    expect "12 -> 13: apt told to keep them out" "$(grep -c '^Package: docker-' /etc/apt/preferences.d/dappnode-docker-plugins)" 2
    expect "12 -> 13: debian's docker-cli installed" "$(is_installed docker-cli)" yes
    expect "12 -> 13: docker command still there" "$(type docker >/dev/null 2>&1 && echo ok)" ok
    expect "12 -> 13: docker compose answers" "$(docker compose version >/dev/null 2>&1 && echo ok)" ok
    expect "12 -> 13: docker-compose answers" "$(docker-compose version >/dev/null 2>&1 && echo ok)" ok
    expect "12 -> 13: docker repository switched" "$(grep -c 'debian trixie stable' /etc/apt/sources.list.d/docker.list)" 1
    expect "12 -> 13: firmware component not duplicated" "$(grep -c 'non-free-firmware non-free-firmware' /etc/apt/sources.list)" 0
    expect "12 -> 13: packages fully installed" "$(dpkg --audit | wc -l)" 0

    check=$(bash $SCRIPT --check)
    expect "after 13: no newer release offered" "$(echo "$check" | field targetCodename)" ""
    bash $SCRIPT --upgrade
    expect "on the latest release: upgrade refuses" "$?" 1
    expect "on the latest release: still trixie" "$(codename)" trixie
    expect "on the latest release: reason" "$(bash $SCRIPT --status | field message)" "There is no newer release to upgrade trixie to"
    ;;

unreachable-repository)
    prepare_host
    # A source that stops answering once the release name changes
    echo "deb http://127.0.0.1:9/debian bullseye main" >/etc/apt/sources.list.d/broken.list
    before=$(sources_sum)
    expect "check: third party source counted" "$(bash $SCRIPT --check | field thirdPartySources)" 1

    bash $SCRIPT --upgrade
    expect "exit code" "$?" 1
    status=$(bash $SCRIPT --status)
    echo "      status: $status"
    expect "status state" "$(echo "$status" | field state)" failed
    expect "status step" "$(echo "$status" | field step)" switching-sources
    expect "status message" "$(echo "$status" | field message)" "Could not reach the repositories of bookworm. Nothing was changed"
    expect "release unchanged" "$(codename)" bullseye
    expect "sources restored byte for byte" "$(sources_sum)" "$before"
    expect "resume marker removed" "$([ -e $TARGET_FILE ] && echo present || echo absent)" absent
    expect "next check offers bookworm again, not a resume" "$(bash $SCRIPT --check | field resumeTarget)" ""
    ;;

held-package)
    prepare_host
    apt-mark hold tar >/dev/null
    before=$(sources_sum)
    expect "check: reports the held package" "$(bash $SCRIPT --check | field heldPackages)" tar

    bash $SCRIPT --upgrade
    expect "exit code" "$?" 1
    expect "status state" "$(bash $SCRIPT --status | field state)" failed
    expect "status message" "$(bash $SCRIPT --status | field message)" "These packages are on hold and block the upgrade: tar"
    expect "release unchanged" "$(codename)" bullseye
    expect "sources untouched" "$(sources_sum)" "$before"
    ;;

not-debian)
    prepare_host
    before=$(sources_sum)
    sed -i 's/^ID=debian$/ID=ubuntu/' /etc/os-release

    bash $SCRIPT --upgrade
    expect "exit code" "$?" 1
    expect "status message" "$(bash $SCRIPT --status | field message)" "Only Debian can be upgraded, this host runs ubuntu"
    expect "sources untouched" "$(sources_sum)" "$before"
    ;;

resume)
    prepare_host
    # State left by an upgrade that stopped while installing: sources already on the
    # next release, marker present, last status failed
    mkdir -p /usr/src/dappnode/logs /var/lib/dappnode/os-upgrade
    sed -i -E '/^[[:space:]]*deb(-src)?[[:space:]]+cdrom:/ s/^/# /' /etc/apt/sources.list
    sed -i -E 's/\bbullseye\b/bookworm/g' /etc/apt/sources.list /etc/apt/sources.list.d/docker.list
    echo bookworm >$TARGET_FILE
    echo '{"state": "failed", "step": "installing", "from": "bullseye", "to": "bookworm", "startedAt": "2026-12-17T10:00:00Z", "finishedAt": "2026-12-17T10:20:00Z", "message": "The upgrade stopped while installing"}' >$STATUS_FILE
    expect "still reports bullseye before resuming" "$(codename)" bullseye
    check=$(bash $SCRIPT --check)
    expect "check: asks to resume bookworm" "$(echo "$check" | field resumeTarget)" bookworm
    expect "check: target is the interrupted one" "$(echo "$check" | field targetCodename)" bookworm

    bash $SCRIPT --upgrade
    expect "exit code" "$?" 0
    expect "release" "$(codename)" bookworm
    status=$(bash $SCRIPT --status)
    expect "status state" "$(echo "$status" | field state)" success
    expect "status keeps the original release" "$(echo "$status" | field from)" bullseye
    expect "resume marker removed" "$([ -e $TARGET_FILE ] && echo present || echo absent)" absent
    expect "packages fully installed" "$(dpkg --audit | wc -l)" 0
    expect "log says it resumed" "$(grep -c 'Resuming the upgrade to Debian 12 (bookworm)' $LOG_FILE)" 1
    ;;

*)
    echo "Usage: $0 upgrade-twice | unreachable-repository | held-package | not-debian | resume"
    exit 2
    ;;
esac
finish
