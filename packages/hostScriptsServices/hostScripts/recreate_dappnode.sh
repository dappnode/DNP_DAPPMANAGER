#!/bin/bash

# Watchdog for the dappmanager container, run by recreate-dappnode.timer.
# The dappmanager is the only window of the user into dappnode, so if it is down for any
# reason this script brings it back, from the least to the most drastic action:
#   1. docker restart, if the container exists but is stopped
#   2. docker compose up --force-recreate
#   3. Reinstall the core packages with the dappnode installer, at most once a day
# After each action the dappmanager must stay up for a while, or the next one is tried
#
# It never acts
# - During an update of the host, docker or the dappmanager
# - On a node stopped on purpose (dappnode_stop): no other core container is alive

set -o pipefail

# These can only be overridden to test the script against other containers and files
DAPPMANAGER_CONTAINER_NAME="${DAPPMANAGER_CONTAINER_NAME:-DAppNodeCore-dappmanager.dnp.dappnode.eth}"
RESTART_CONTAINER_NAME="${RESTART_CONTAINER_NAME:-DAppNodeTool-restart.dnp.dappnode.eth}"
CORE_CONTAINER_PREFIX="${CORE_CONTAINER_PREFIX:-DAppNodeCore-}"
DNCORE_DIR="${DNCORE_DIR:-/usr/src/dappnode/DNCORE}"
LOG_DIR="${LOG_DIR:-/usr/src/dappnode/logs}"
LOCK_FILE="${LOCK_FILE:-/run/recreate-dappnode.lock}"
INSTALLER_URL="${INSTALLER_URL:-https://installer.dappnode.io}"
# Time for a transient state to pass
SETTLE_SECONDS="${SETTLE_SECONDS:-25}"
# Docker waits up to 1 minute between restarts: this is enough to see 2 of them
WATCH_SECONDS="${WATCH_SECONDS:-180}"

DAPPMANAGER_COMPOSE_FILE="${DNCORE_DIR}/docker-compose-dappmanager.yml"
LOG_FILE="${LOG_DIR}/recreate_dappnode.log"
# Its modification time is the time of the last reinstall
REINSTALL_STAMP_FILE="${LOG_DIR}/recreate_dappnode.last_reinstall"
REINSTALL_INTERVAL_SECONDS=$((24 * 60 * 60))
REINSTALL_MIN_FREE_MB=5000

log() {
    echo "$(date '+%Y-%m-%d %H:%M:%S') [recreate_dappnode]: $1" | tee -a "$LOG_FILE"
}

fail() {
    log "ERROR: $1"
    exit 1
}

# Runs a command and logs its output. With pipefail it returns the exit code of the command
run_logged() {
    log "Running: $*"
    "$@" 2>&1 | tee -a "$LOG_FILE"
}

#######################
######## STATE ########
#######################

# Prints a property of the dappmanager container, or nothing if there is no such container
inspect_dappmanager() {
    docker container inspect --format "$1" "$DAPPMANAGER_CONTAINER_NAME" 2>/dev/null
}

# Prints the status given by docker, or "missing"
dappmanager_status() {
    local status
    # When the container does not exist docker still prints an empty line
    status=$(inspect_dappmanager '{{.State.Status}}')
    echo "${status:-missing}"
}

restart_count() {
    local count
    count=$(inspect_dappmanager '{{.RestartCount}}')
    echo "${count:-0}"
}

# A container that crashes some seconds after each start is seen as "running" most of the
# time. True if docker restarted it and that was not long ago
is_recently_restarted() {
    local started_at
    [ "$(restart_count)" -gt 0 ] || return 1
    started_at=$(date -d "$(inspect_dappmanager '{{.State.StartedAt}}')" +%s) || return 1
    [ $(($(date +%s) - started_at)) -lt "$WATCH_SECONDS" ]
}

# Watches the dappmanager for a while. True if it ends up running, with at most one restart
stays_up() {
    local count_before
    count_before=$(restart_count)
    sleep "$WATCH_SECONDS"
    [ "$(dappmanager_status)" = "running" ] && [ $(($(restart_count) - count_before)) -lt 2 ]
}

# True if any core container other than the dappmanager is running, paused or restarting
is_other_core_alive() {
    local name
    while IFS= read -r name; do
        [ "$name" = "$DAPPMANAGER_CONTAINER_NAME" ] && continue
        [[ "$name" == "$CORE_CONTAINER_PREFIX"* ]] && return 0
    done < <(docker ps --format '{{.Names}}')
    return 1
}

# dappnode_stop stops every container, and none is left running, paused or restarting.
# dappnode_down also removes them, but the compose files stay
is_stopped_on_purpose() {
    case "$(dappmanager_status)" in
    running | restarting) return 1 ;;
    missing) [ -f "$DAPPMANAGER_COMPOSE_FILE" ] || return 1 ;;
    esac
    ! is_other_core_alive
}

# Must be called right before every action. Exits if this is not the moment to act
check_guards() {
    local unit
    # Checked before docker: an upgrade can remove docker for a while
    for unit in docker-upgrade.service os-upgrade.service update-upgrade-host.service; do
        # A oneshot service is "activating", not "active", for as long as its script runs
        case "$(systemctl is-active "$unit" 2>/dev/null)" in
        active | activating) exit 0 ;;
        esac
    done

    # Without docker every container looks missing
    timeout 60 docker info >/dev/null 2>&1 || fail "Docker is not reachable, cannot check the dappmanager"

    # This container recreates the dappmanager when it updates or restarts itself
    if docker ps --format '{{.Names}}' | grep -qxF "$RESTART_CONTAINER_NAME"; then exit 0; fi

    # Dappnode is being uninstalled
    [ -d "$DNCORE_DIR" ] || exit 0

    if is_stopped_on_purpose; then
        log "Neither the dappmanager nor any other core package is running: assuming dappnode was stopped on purpose"
        exit 0
    fi
}

#######################
####### ACTIONS #######
#######################

# docker compose names the new container <id>_<name> until the old one is removed. If it is
# interrupted that name stays, and neither docker nor dappnode find the dappmanager by its name.
# True if the name was restored
restore_container_name() {
    local name leftovers=()
    [ "$(dappmanager_status)" = "missing" ] || return 1
    while IFS= read -r name; do
        [[ "$name" =~ ^[0-9a-f]{12}_ && "${name#*_}" = "$DAPPMANAGER_CONTAINER_NAME" ]] && leftovers+=("$name")
    done < <(docker ps -a --format '{{.Names}}')

    # With more than one there is no way to know which is the good one: recreate it instead
    [ "${#leftovers[@]}" -eq 1 ] || return 1
    log "Found the dappmanager as ${leftovers[0]}, left by an interrupted update"
    run_logged docker rename "${leftovers[0]}" "$DAPPMANAGER_CONTAINER_NAME"
}

# Prints the optional core packages of this node, for the installer not to add the others:
# by default it installs them all, also in nodes installed with --lite or --minimal
installed_packages() {
    local package packages="BIND,DAPPMANAGER,NOTIFICATIONS,PREMIUM"
    # Without compose files there is no way to know them: let the installer decide
    [ -f "${DNCORE_DIR}/docker-compose-bind.yml" ] || return 0
    for package in HTTPS IPFS VPN WIREGUARD WIFI; do
        [ -f "${DNCORE_DIR}/docker-compose-${package,,}.yml" ] && packages+=",${package}"
    done
    echo "$packages"
}

download() {
    if type wget >/dev/null 2>&1; then
        wget -q -O "$2" "$1"
    else
        curl -fsSL -o "$2" "$1"
    fi
}

# Last resort. The installer deletes the compose files of the core packages, and with them
# their settings, before it downloads the new ones. User packages and volumes are not touched
reinstall() {
    local installer packages last_reinstall free_mb status
    check_guards

    last_reinstall=$(stat -c %Y "$REINSTALL_STAMP_FILE" 2>/dev/null || echo 0)
    [ $(($(date +%s) - last_reinstall)) -ge "$REINSTALL_INTERVAL_SECONDS" ] ||
        fail "Dappnode was already reinstalled in the last 24 hours and the dappmanager is still down. Check the reason with: docker logs --tail 100 ${DAPPMANAGER_CONTAINER_NAME}"

    # A full disk can be the reason why the dappmanager is down, and would break the reinstall
    free_mb=$(df -Pm "$DNCORE_DIR" | awk 'NR==2 {print $4}')
    [ "${free_mb:-0}" -ge "$REINSTALL_MIN_FREE_MB" ] ||
        fail "Cannot reinstall dappnode with ${free_mb:-0} MB of free disk space, ${REINSTALL_MIN_FREE_MB} MB are needed"

    installer=$(mktemp) || fail "Could not create a temporary file"
    # shellcheck disable=SC2064
    trap "rm -f '$installer'" EXIT
    download "$INSTALLER_URL" "$installer" || fail "Could not download the installer from ${INSTALLER_URL}"
    # An error page or a partial download must never run as root
    head -n 1 "$installer" | grep -q '^#!.*bash' && bash -n "$installer" 2>/dev/null ||
        fail "What ${INSTALLER_URL} returned is not a valid installer"

    # The download can take long enough for an update to start or the dappmanager to recover.
    check_guards
    if [ "$(dappmanager_status)" = "running" ]; then
        # A crash loop can also look healthy between restarts.
        if stays_up; then
            log "The dappmanager recovered during the download, skipping the reinstall"
            exit 0
        fi
        check_guards
    fi

    # Without a stamp the reinstall would repeat on every run
    touch "$REINSTALL_STAMP_FILE" || fail "Could not write ${REINSTALL_STAMP_FILE}"

    packages=$(installed_packages)
    log "Reinstalling dappnode, packages: ${packages:-all}. Details in ${LOG_DIR}/dappnode_install.log"
    # The installer keeps its own log. Its output is not logged because it has the VPN credentials
    UPDATE=true PACKAGES="$packages" bash "$installer" >/dev/null 2>>"$LOG_FILE"
    status=$?
    log "The installer finished with exit code ${status}"
    return "$status"
}

# Tries each action until the dappmanager stays up
recover() {
    check_guards
    if restore_container_name && [ "$(dappmanager_status)" = "running" ]; then return 0; fi

    case "$(dappmanager_status)" in
    created | exited | dead | paused)
        run_logged docker restart "$DAPPMANAGER_CONTAINER_NAME" && stays_up && return 0
        check_guards
        ;;
    esac

    if [ -f "$DAPPMANAGER_COMPOSE_FILE" ]; then
        run_logged docker compose -f "$DAPPMANAGER_COMPOSE_FILE" up -d --force-recreate && stays_up && return 0
    else
        log "${DAPPMANAGER_COMPOSE_FILE} does not exist"
    fi

    reinstall && stays_up
}

main() {
    mkdir -p "$LOG_DIR"
    exec 9>"$LOCK_FILE" || exit 1
    flock -n 9 || exit 0

    check_guards

    case "$(dappmanager_status)" in
    running)
        if ! is_recently_restarted || stays_up; then
            [ -f "$DAPPMANAGER_COMPOSE_FILE" ] || fail "The dappmanager is running but ${DAPPMANAGER_COMPOSE_FILE} does not exist"
            exit 0
        fi
        ;;
    restarting) stays_up && exit 0 ;;
    *)
        sleep "$SETTLE_SECONDS"
        [ "$(dappmanager_status)" = "running" ] && exit 0
        ;;
    esac

    log "The dappmanager is down or crash-looping. Status: $(dappmanager_status), restarts: $(restart_count)"
    recover || fail "Could not recover the dappmanager"
    log "The dappmanager was recovered"
}

# A new dappmanager overwrites this file while it runs, and bash reads a script as it goes:
# all of it must be loaded before starting, and it must exit without reading another line
main; exit
