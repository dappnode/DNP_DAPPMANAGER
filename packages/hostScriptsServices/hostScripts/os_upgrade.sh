#!/bin/bash

# Upgrades the host in place to the next Debian major release, one release per run.
#   --check:   prints a json with the facts needed to decide if the upgrade can start
#   --status:  prints a json with the state of the last upgrade, or of the one running
#   --upgrade: runs the upgrade and reboots. Meant to run from os-upgrade.service: it
#              restarts docker, so it must not be a child of a container
#
# The upgrade
#   1. Repairs any interrupted package operation and updates the current release
#   2. Points the apt sources (docker included) to the next release, keeping a backup
#   3. Downloads every package first. Up to here a failure restores the sources and
#      leaves the system as it was
#   4. Installs the packages. From here a failure leaves the release half upgraded:
#      running --upgrade again resumes it
#   5. Reboots into the new kernel

export DEBIAN_FRONTEND=noninteractive
export APT_LISTCHANGES_FRONTEND=none
# needrestart must not prompt or restart services in the middle of the upgrade
export NEEDRESTART_SUSPEND=1

LOG_DIR="/usr/src/dappnode/logs"
LOG_FILE="${LOG_DIR}/os_upgrade.log"
STATUS_FILE="${LOG_DIR}/os_upgrade.status"
STATE_DIR="/var/lib/dappnode/os-upgrade"
# Holds the target release from the moment the sources are switched until the upgrade ends
TARGET_FILE="${STATE_DIR}/target"
SOURCES_BACKUP_DIR="${STATE_DIR}/sources-backup"
LOCK_FILE="${STATE_DIR}/lock"
DOCKER_PREFERENCES_FILE="/etc/apt/preferences.d/dappnode-docker-plugins"
SERVICE_NAME="os-upgrade.service"

# Minimum free space, in MB, to start an upgrade
MIN_ROOT_FREE_MB=5000
MIN_BOOT_FREE_MB=150

# Keeps the configuration files of the host, waits for other package operations to end,
# and downloads again when the connection drops
APT_OPTIONS=(-y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold -o DPkg::Lock::Timeout=600 -o Acquire::Retries=3)
# Without this, apt-get update succeeds even when a repository does not answer
APT_UPDATE_STRICT=(-o APT::Update::Error-Mode=any -o Acquire::Retries=3)

log() {
    echo "$(date '+%Y-%m-%d %H:%M:%S') [os_upgrade]: $1"
}

# Next Debian major release. Debian only supports upgrading one release at a time
next_codename() {
    case "$1" in
    bullseye) echo "bookworm" ;;
    bookworm) echo "trixie" ;;
    *) echo "" ;;
    esac
}

release_name() {
    case "$1" in
    bullseye) echo "Debian 11 (bullseye)" ;;
    bookworm) echo "Debian 12 (bookworm)" ;;
    trixie) echo "Debian 13 (trixie)" ;;
    *) echo "$1" ;;
    esac
}

# Sets OS_ID and CURRENT_CODENAME
read_os_release() {
    OS_ID=""
    CURRENT_CODENAME=""
    if [ -f /etc/os-release ]; then
        # shellcheck disable=SC1091
        OS_ID=$(. /etc/os-release && echo "${ID:-}")
        # shellcheck disable=SC1091
        CURRENT_CODENAME=$(. /etc/os-release && echo "${VERSION_CODENAME:-}")
    fi
}

free_mb() {
    df -Pm "$1" 2>/dev/null | awk 'NR==2 {print $4}'
}

sources_files() {
    local file
    for file in /etc/apt/sources.list /etc/apt/sources.list.d/*.list /etc/apt/sources.list.d/*.sources; do
        [ -f "$file" ] && echo "$file"
    done
}

# Package holds make apt keep old versions, which can leave the release half upgraded
held_packages() {
    apt-mark showhold 2>/dev/null | tr '\n' ' ' | sed 's/ *$//'
}

is_dpkg_healthy() {
    [ -z "$(dpkg --audit 2>/dev/null)" ]
}

can_reach_release() {
    local host="deb.debian.org" path="/debian/dists/$1/Release"
    if type curl >/dev/null 2>&1; then
        curl -fsSI --max-time 20 "http://${host}${path}" >/dev/null 2>&1
    elif type wget >/dev/null 2>&1; then
        wget -q --spider --timeout=20 "http://${host}${path}" >/dev/null 2>&1
    else
        # Neither tool is guaranteed on the host: ask with bash alone
        timeout 20 bash -c 'exec 3<>"/dev/tcp/$1/80" && printf "HEAD %s HTTP/1.0\r\nHost: %s\r\n\r\n" "$2" "$1" >&3 && head -n 1 <&3 | grep -q " 200 "' _ "$host" "$path" >/dev/null 2>&1
    fi
}

is_installed() {
    dpkg-query -W -f='${Status}' "$1" 2>/dev/null | grep -q "ok installed"
}

# Old installs have Docker packages that apt considers no longer needed, like the
# compose plugin next to Debian's own docker.io. Dappnode uses them: keep them all
keep_docker_packages() {
    local package
    for package in docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin docker.io docker-compose; do
        if is_installed "$package"; then
            apt-mark manual "$package" >/dev/null 2>&1 || log "Could not mark ${package} as needed"
        fi
    done
}

# From Debian 13, Debian's own docker-compose and docker-buildx install the same files as
# Docker's plugins, and dpkg stops the upgrade when it finds both. Dappnode uses Docker's
# plugins: where one is installed, Debian's package is removed and apt is told to never
# install it. Takes the target release
prefer_docker_plugins() {
    local tool
    # Debian 12 still has the old docker-compose, which does not clash
    [ "$1" = "bookworm" ] && return 0

    rm -f "$DOCKER_PREFERENCES_FILE"
    for tool in compose buildx; do
        is_installed "docker-${tool}-plugin" || continue
        log "Keeping Docker's ${tool} plugin instead of Debian's docker-${tool}"
        printf 'Package: docker-%s\nPin: release *\nPin-Priority: -1\n\n' "$tool" >>"$DOCKER_PREFERENCES_FILE" || return 1
        if is_installed "docker-${tool}"; then
            apt-get "${APT_OPTIONS[@]}" remove "docker-${tool}" || return 1
            # Debian's docker-compose was also the docker-compose command, which old scripts call
            if [ "$tool" = "compose" ] && ! type docker-compose >/dev/null 2>&1; then
                printf '#!/bin/bash\ndocker compose "$@"\n' >/usr/local/bin/docker-compose || return 1
                chmod +x /usr/local/bin/docker-compose
            fi
        fi
    done
}

# From Debian 13 the docker command is a package of its own, which docker.io only
# recommends: apt can upgrade docker.io and leave the host without the command
ensure_docker_command() {
    is_installed docker.io || return 0
    type docker >/dev/null 2>&1 && return 0
    log "Installing the docker command, which is now a separate package"
    apt-get "${APT_OPTIONS[@]}" install docker-cli
}

# A oneshot service is "activating", not "active", for as long as its script runs
is_service_active() {
    type systemctl >/dev/null 2>&1 || return 1
    case "$(systemctl is-active "$SERVICE_NAME" 2>/dev/null)" in
    active | activating) return 0 ;;
    *) return 1 ;;
    esac
}

#######################
######## CHECK ########
#######################

check() {
    read_os_release
    local target resumeTarget="" rootFree aptFree bootFree
    local dockerThroughApt=false dpkgHealthy=false canReachTarget=false thirdPartySources

    target=$(next_codename "$CURRENT_CODENAME")
    # An upgrade that already switched the sources must be resumed, never started over
    [ -f "$TARGET_FILE" ] && resumeTarget=$(cat "$TARGET_FILE")
    [ -n "$resumeTarget" ] && target="$resumeTarget"

    rootFree=$(free_mb /)
    aptFree=$(free_mb /var/cache/apt/archives)
    bootFree=$(free_mb /boot)
    [ -f /etc/apt/sources.list.d/docker.list ] && dockerThroughApt=true
    is_dpkg_healthy && dpkgHealthy=true
    [ -n "$target" ] && can_reach_release "$target" && canReachTarget=true
    thirdPartySources=$(sources_files | xargs -r grep -hE '^[[:space:]]*deb' 2>/dev/null |
        grep -cvE 'debian\.org|download\.docker\.com|cdrom:')

    echo -n "{\"os\": \"${OS_ID}\", \"currentCodename\": \"${CURRENT_CODENAME}\", \"currentName\": \"$(release_name "$CURRENT_CODENAME")\", \"targetCodename\": \"${target}\", \"targetName\": \"$(release_name "$target")\", \"resumeTarget\": \"${resumeTarget}\", \"rootFreeMb\": \"${rootFree:-0}\", \"aptCacheFreeMb\": \"${aptFree:-0}\", \"bootFreeMb\": \"${bootFree:-0}\", \"minRootFreeMb\": \"${MIN_ROOT_FREE_MB}\", \"minBootFreeMb\": \"${MIN_BOOT_FREE_MB}\", \"isDockerInstalledThroughApt\": \"${dockerThroughApt}\", \"isDpkgHealthy\": \"${dpkgHealthy}\", \"heldPackages\": \"$(held_packages)\", \"canReachTargetRepo\": \"${canReachTarget}\", \"thirdPartySources\": \"${thirdPartySources:-0}\"}"
}

#######################
######## STATUS #######
#######################

status() {
    local active=false
    is_service_active && active=true
    if [ -f "$STATUS_FILE" ]; then
        # The status file is a flat json object: add the live service state to it
        sed -e "s/}[[:space:]]*$/, \"serviceActive\": \"${active}\"}/" "$STATUS_FILE" | tr -d '\n'
    else
        echo -n "{\"state\": \"none\", \"serviceActive\": \"${active}\"}"
    fi
}

# state: running | success | failed
write_status() {
    local state="$1" step="$2" message="$3" finishedAt=""
    [ "$state" != "running" ] && finishedAt=$(date -u '+%Y-%m-%dT%H:%M:%SZ')
    # Messages are fixed strings from this script, quotes are stripped as a safety net
    message=${message//\"/}
    echo "{\"state\": \"${state}\", \"step\": \"${step}\", \"from\": \"${FROM_CODENAME}\", \"to\": \"${TARGET_CODENAME}\", \"startedAt\": \"${STARTED_AT}\", \"finishedAt\": \"${finishedAt}\", \"message\": \"${message}\"}" >"${STATUS_FILE}.tmp"
    mv "${STATUS_FILE}.tmp" "$STATUS_FILE"
}

#######################
####### UPGRADE #######
#######################

fail() {
    log "ERROR: $1"
    write_status "failed" "$STEP" "$1"
    resume_apt_timers
    exit 1
}

set_step() {
    STEP="$1"
    log "Step: $STEP"
    write_status "running" "$STEP" ""
}

pause_apt_timers() {
    type systemctl >/dev/null 2>&1 || return 0
    systemctl stop apt-daily.timer apt-daily-upgrade.timer unattended-upgrades.service >/dev/null 2>&1 || true
}

resume_apt_timers() {
    type systemctl >/dev/null 2>&1 || return 0
    systemctl start apt-daily.timer apt-daily-upgrade.timer unattended-upgrades.service >/dev/null 2>&1 || true
}

backup_sources() {
    local file
    rm -rf "$SOURCES_BACKUP_DIR"
    mkdir -p "$SOURCES_BACKUP_DIR"
    for file in $(sources_files); do
        cp -a --parents "$file" "$SOURCES_BACKUP_DIR" || return 1
    done
}

restore_sources() {
    [ -d "${SOURCES_BACKUP_DIR}/etc/apt" ] || return 1
    cp -a "${SOURCES_BACKUP_DIR}/etc/apt/." /etc/apt/ || return 1
    rm -f "$TARGET_FILE"
    log "Restored the apt sources of ${FROM_CODENAME}"
    apt-get update >/dev/null 2>&1 || true
}

switch_sources() {
    local from="$1" to="$2" file
    for file in $(sources_files); do
        # The install media is not available after the installation
        sed -i -E '/^[[:space:]]*deb(-src)?[[:space:]]+cdrom:/ s/^/# /' "$file" || return 1
        # Covers the release and its -security, -updates and -backports suites, and docker's repository
        sed -i -E "s/\b${from}\b/${to}/g" "$file" || return 1
        # Since Debian 12 the firmware lives in its own component
        sed -i -E '/debian\.org/ { /non-free-firmware/! s/([[:space:]])non-free([[:space:]]|$)/\1non-free non-free-firmware\2/ }' "$file" || return 1
    done
}

upgrade() {
    mkdir -p "$LOG_DIR" "$STATE_DIR"
    exec >>"$LOG_FILE" 2>&1

    # Only one upgrade at a time
    exec 9>"$LOCK_FILE"
    if ! flock -n 9; then
        log "Another OS upgrade is already running"
        exit 1
    fi

    read_os_release
    STARTED_AT=$(date -u '+%Y-%m-%dT%H:%M:%SZ')
    FROM_CODENAME="$CURRENT_CODENAME"
    TARGET_CODENAME=""
    STEP="preparing"
    local resuming=false

    if [ -f "$TARGET_FILE" ]; then
        # The sources were already switched by a previous run: finish that upgrade
        resuming=true
        TARGET_CODENAME=$(cat "$TARGET_FILE")
        [ -f "$STATUS_FILE" ] && FROM_CODENAME=$(sed -n 's/.*"from": "\([^"]*\)".*/\1/p' "$STATUS_FILE")
        log "Resuming the upgrade to $(release_name "$TARGET_CODENAME")"
    else
        TARGET_CODENAME=$(next_codename "$CURRENT_CODENAME")
    fi

    set_step "preparing"
    [ "$(id -u)" = "0" ] || fail "The upgrade must run as root"
    [ "$OS_ID" = "debian" ] || fail "Only Debian can be upgraded, this host runs ${OS_ID:-an unknown system}"
    [ -n "$TARGET_CODENAME" ] || fail "There is no newer release to upgrade ${CURRENT_CODENAME:-this host} to"
    log "Upgrading $(release_name "$FROM_CODENAME") to $(release_name "$TARGET_CODENAME")"

    pause_apt_timers

    # A package operation interrupted in the past would make every later step fail
    dpkg --configure -a || fail "Could not finish a previously interrupted package operation"
    apt-get "${APT_OPTIONS[@]}" --fix-broken install || fail "Could not repair broken packages"

    if [ "$resuming" = false ]; then
        local held
        held=$(held_packages)
        [ -z "$held" ] || fail "These packages are on hold and block the upgrade: ${held}"
        [ "$(free_mb /)" -ge "$MIN_ROOT_FREE_MB" ] || fail "Not enough free disk space, ${MIN_ROOT_FREE_MB} MB are needed"
        [ "$(free_mb /var/cache/apt/archives)" -ge "$MIN_ROOT_FREE_MB" ] || fail "Not enough free disk space for the packages, ${MIN_ROOT_FREE_MB} MB are needed"
        [ "$(free_mb /boot)" -ge "$MIN_BOOT_FREE_MB" ] || fail "Not enough free space in /boot, ${MIN_BOOT_FREE_MB} MB are needed"

        # The repositories of an end-of-life release may be gone: best effort
        set_step "updating-current-release"
        if apt-get update; then
            apt-get "${APT_OPTIONS[@]}" upgrade || log "Could not update ${FROM_CODENAME} first, continuing"
        else
            log "Could not reach the repositories of ${FROM_CODENAME}, continuing"
        fi

        set_step "switching-sources"
        backup_sources || fail "Could not back up the apt sources"
        if ! switch_sources "$FROM_CODENAME" "$TARGET_CODENAME"; then
            restore_sources
            fail "Could not switch the apt sources. Nothing was changed"
        fi
        echo "$TARGET_CODENAME" >"$TARGET_FILE"

        if ! apt-get "${APT_UPDATE_STRICT[@]}" update; then
            restore_sources
            fail "Could not reach the repositories of ${TARGET_CODENAME}. Nothing was changed"
        fi

        # Download everything before touching the system, so a network failure changes nothing
        set_step "downloading"
        if ! apt-get "${APT_OPTIONS[@]}" --download-only full-upgrade; then
            restore_sources
            fail "Could not download the packages of ${TARGET_CODENAME}. Nothing was changed"
        fi
    else
        apt-get "${APT_UPDATE_STRICT[@]}" update || fail "Could not reach the repositories of ${TARGET_CODENAME}"
    fi

    # Point of no return: from here a failure must be resumed, not rolled back
    set_step "installing"
    prefer_docker_plugins "$TARGET_CODENAME" ||
        fail "Could not prepare the Docker packages for ${TARGET_CODENAME}. Run the upgrade again to resume it"
    apt-get "${APT_OPTIONS[@]}" upgrade --without-new-pkgs ||
        fail "The upgrade stopped while installing. Do not power off the host. Run the upgrade again to resume it"
    apt-get "${APT_OPTIONS[@]}" full-upgrade ||
        fail "The upgrade stopped while installing. Do not power off the host. Run the upgrade again to resume it"
    ensure_docker_command ||
        fail "Could not install the docker command. Do not power off the host. Run the upgrade again to resume it"

    set_step "cleaning"
    keep_docker_packages
    apt-get "${APT_OPTIONS[@]}" autoremove || log "Could not remove the packages that are no longer needed"
    apt-get clean || true

    set_step "verifying"
    read_os_release
    [ "$CURRENT_CODENAME" = "$TARGET_CODENAME" ] ||
        fail "The host reports ${CURRENT_CODENAME} after the upgrade, expected ${TARGET_CODENAME}"
    is_dpkg_healthy || fail "Some packages are not fully installed after the upgrade"

    rm -f "$TARGET_FILE"
    STEP="done"
    write_status "success" "done" "Upgraded to $(release_name "$TARGET_CODENAME")"
    log "Upgraded to $(release_name "$TARGET_CODENAME")"

    # The new kernel only runs after a reboot
    if [ "${OS_UPGRADE_NO_REBOOT:-}" = "true" ]; then
        log "Skipping the reboot"
        resume_apt_timers
    else
        log "Rebooting"
        systemctl reboot
    fi
}

#######################
###### MAIN LOOP ######
#######################

case "${1:-}" in
--check)
    check
    exit 0
    ;;
--status)
    status
    exit 0
    ;;
--upgrade)
    upgrade
    exit 0
    ;;
*)
    echo "Usage: $0 --check | --status | --upgrade"
    exit 1
    ;;
esac
