#!/bin/bash

# Use a switch to determine the action
#   --check: it will print a json with: eturns a json with the following properties {isDockerInstalledThroughApt: boolean, isDockerInUnattendedUpgrades: boolean, dockerHostVersion: string, dockerLatestVersion: string}
#   --upgrade: it will
#       0. Get download urls depending on the OS
#       1. Update the apt package index, to know the latest docker version
#       2. Unless docker is already installed through apt and up to date: check if the internet and DNS are active, set up the repository, download docker-ce, docker-ce-cli, containerd.io, docker-buildx-plugin, and docker-compose-plugin, and only then install them in place of the legacy docker packages
#       3. Add Docker to unattended upgrades
#       4. Create an alias for docker-compose if it is not installed

# constants
export DEBIAN_FRONTEND=noninteractive
# Own drop-in file: 50unattended-upgrades is rewritten by the core package and by the distribution
DOCKER_APT_CONF_FILE="/etc/apt/apt.conf.d/52dappnode-docker"
DOCKER_COMPONENTS=(docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin)
# Packages of the distributions that clash with the ones above
LEGACY_DOCKER_PACKAGES=(docker.io docker-doc docker-compose docker-compose-v2 docker-buildx podman-docker containerd runc)
DOCKER_LIST_FILE="/etc/apt/sources.list.d/docker.list"
DOCKER_KEY_FILE="/etc/apt/keyrings/docker.asc"
# Keep the configuration files of the host instead of asking, which fails without a terminal, and wait for other apt runs to end
APT_INSTALL_OPTIONS=(-y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold -o DPkg::Lock::Timeout=300)
LOG_FILE="/usr/src/dappnode/logs/docker_upgrade.log"

# Initialize variables
isDockerInstalledThroughApt=false
isDockerInUnattendedUpgrades=false
dockerHostVersion=""
dockerLatestVersion=""

log() {
    echo "$(date '+%Y-%m-%d %H:%M:%S') [docker_update.log]:  $1" | tee -a ${LOG_FILE}
}

# Get the current version of Docker
function getDockerHostVersion() {
    dockerHostVersion=$(docker version --format '{{.Server.Version}}' | grep -oE '^[0-9]+\.[0-9]+\.[0-9]+')
}

# Get the latest version of Docker
function getDockerLatestVersion() {
    # docker latest version might be empty if docker is not installed through apt
    dockerLatestVersion=$(apt-cache madison docker-ce | head -n 1 | awk '{print $3}' | sed -E 's/^[0-9]+:([0-9]+\.[0-9]+\.[0-9]+).*/\1/')
}

# Check if Docker is installed through apt
function getIsDockerInstalledThroughApt() {
    # Check if docker is installed via apt
    # The docker.list file is created by the docker installation script
    if [ -f "${DOCKER_LIST_FILE}" ]; then
        isDockerInstalledThroughApt=true
    fi
}

# A package on hold is also installed: its status is "hold ok installed"
function isPackageInstalled() {
    [[ "$(dpkg-query -W -f='${Status}' "$1" 2>/dev/null)" == *" ok installed" ]]
}

# Get the values unattended-upgrades gives to ${distro_id} and ${distro_codename}
function getDistro() {
    distroId=$(lsb_release -si 2>/dev/null)
    distroCodename=$(lsb_release -sc 2>/dev/null)
    if [ -z "$distroId" ] || [ "$distroId" = "n/a" ]; then
        distroId=$(. /etc/os-release 2>/dev/null && echo "${ID^}")
    fi
    if [ -z "$distroCodename" ] || [ "$distroCodename" = "n/a" ]; then
        distroCodename=$(. /etc/os-release 2>/dev/null && echo "$VERSION_CODENAME")
    fi
}

# Check if an origin pattern, such as "origin=Docker,archive=trixie", matches the repository of Docker
#   $1: the pattern, with its variables already replaced
#   $2: codename of the distribution
function matchesDockerRepository() {
    local pattern=$1 codename=$2 token field expected actual
    local -a tokens
    [ -n "${pattern// /}" ] || return 1

    IFS=, read -ra tokens <<<"$pattern"
    for token in "${tokens[@]}"; do
        # read trims the spaces around the field and its value
        read -r field <<<"${token%%=*}"
        read -r expected <<<"${token#*=}"
        case $field in
        o | origin) actual="Docker" ;;
        l | label) actual="Docker CE" ;;
        a | suite | archive) actual=$codename ;;
        c | component) actual="stable" ;;
        site) actual="download.docker.com" ;;
        # The repository of Docker does not declare a codename, only a suite
        n | codename) actual="" ;;
        *) return 1 ;;
        esac
        # Unquoted on purpose: unattended-upgrades accepts wildcards in the values
        # shellcheck disable=SC2053
        [[ $actual == $expected ]] || return 1
    done
    return 0
}

# Check if the effective apt configuration, whatever file it comes from, lets unattended-upgrades upgrade docker
function isDockerAllowedOrigin() {
    local distroId distroCodename line key value
    getDistro
    [ -n "$distroCodename" ] || return 1

    while IFS= read -r line; do
        # Lines look like: Unattended-Upgrade::Origins-Pattern:: "origin=Docker,archive=trixie";
        [[ $line =~ ^([^[:space:]]+)\ \"(.*)\"\;$ ]] || continue
        key=${BASH_REMATCH[1]}
        value=${BASH_REMATCH[2]}
        value=${value//'${distro_id}'/$distroId}
        value=${value//'${distro_codename}'/$distroCodename}
        case $key in
        Unattended-Upgrade::Origins-Pattern::*) ;;
        Unattended-Upgrade::Allowed-Origins::*)
            # Older syntax: "origin:archive" or "origin archive"
            if [[ $value == *:* ]]; then
                value="origin=${value%%:*},archive=${value#*:}"
            else
                value="origin=${value%% *},archive=${value##* }"
            fi
            ;;
        *) continue ;;
        esac
        matchesDockerRepository "$value" "$distroCodename" && return 0
    done < <(apt-config dump 2>/dev/null)
    return 1
}

# Check if unattended upgrades is installed and Docker is in unattended upgrades
function getIsDockerInUnattendedUpgrades() {
    if isPackageInstalled unattended-upgrades && isDockerAllowedOrigin; then
        isDockerInUnattendedUpgrades=true
    else
        isDockerInUnattendedUpgrades=false
    fi
}

# check if docker-compose is installed and create an alias for docker compose if not
# this must only be done after upgrading docker, since docker-compose is a dependency of the older docker version
# DOCKER-COMPOSE FOR LEGACY SCRIPTS, SHOULD BE REMOVED EVENTUALLY
function aliasDockerCompose() {
    if docker-compose -v >/dev/null 2>&1; then
        log "docker-compose is already installed/aliased"
    else
        cat >/usr/local/bin/docker-compose <<EOL
#!/bin/bash
docker compose "\$@"
EOL
        chmod +x /usr/local/bin/docker-compose
    fi
}

# Add Docker to unattended upgrades
# this must only be done after upgrading docker, since docker must be installed through apt
function addDockerToUnattendedUpgrades() {
    if ! isPackageInstalled unattended-upgrades; then
        log "Unattended-upgrades is not installed, installing..."
        apt-get install -y unattended-upgrades 2>&1 | tee -a ${LOG_FILE}
        if [ "${PIPESTATUS[0]}" -ne 0 ]; then
            log "Failed to install unattended-upgrades."
            exit 1
        fi
    fi

    getIsDockerInUnattendedUpgrades
    if [ $isDockerInUnattendedUpgrades = true ]; then
        log "Docker is already in unattended upgrades"
        return
    fi

    log "Add docker to unattended upgrades in ${DOCKER_APT_CONF_FILE}"
    if ! cat >"${DOCKER_APT_CONF_FILE}" <<'EOL'; then
// Managed by the Dappnode dappmanager: lets unattended-upgrades upgrade docker
Unattended-Upgrade::Origins-Pattern:: "origin=Docker,archive=${distro_codename},label=Docker CE";
EOL
        rm -f "${DOCKER_APT_CONF_FILE}"
        log "Failed to write ${DOCKER_APT_CONF_FILE}."
        exit 1
    fi

    # A configuration that apt cannot read breaks every apt command of the host
    if ! apt-config dump >/dev/null 2>&1; then
        rm -f "${DOCKER_APT_CONF_FILE}"
        log "apt cannot read its configuration, removed ${DOCKER_APT_CONF_FILE}."
        exit 1
    fi

    getIsDockerInUnattendedUpgrades
    if [ $isDockerInUnattendedUpgrades = false ]; then
        log "Docker is still not in unattended upgrades, another file in /etc/apt/apt.conf.d may override ${DOCKER_APT_CONF_FILE}."
        exit 1
    fi
}

# Get the download URLs for the Docker repository depending on the OS
function getDowloadUrls() {
    # Check the OS
    if type lsb_release >/dev/null 2>&1; then
        OS=$(lsb_release -si)
    elif [ -f /etc/os-release ]; then
        source /etc/os-release
        OS=$NAME
    elif [ -f /etc/lsb-release ]; then
        source /etc/lsb-release
        OS=$DISTRIB_ID
    elif [ -f /etc/debian_version ]; then
        OS=Debian
    else
        OS=$(uname -s)
    fi

    if echo "$OS" | grep -Ei "(Debian)" >/dev/null 2>&1; then
        DOWNLOAD_GPG_URL="https://download.docker.com/linux/debian/gpg"
        DOWNLOAD_REPO_URL="https://download.docker.com/linux/debian"
    elif echo "$OS" | grep -Ei "(Ubuntu)" >/dev/null 2>&1; then
        DOWNLOAD_GPG_URL="https://download.docker.com/linux/ubuntu/gpg"
        DOWNLOAD_REPO_URL="https://download.docker.com/linux/ubuntu"
    elif echo "$OS" | grep -Ei "(Raspbian)" >/dev/null 2>&1; then
        DOWNLOAD_GPG_URL="https://download.docker.com/linux/raspbian/gpg"
        DOWNLOAD_REPO_URL="https://download.docker.com/linux/raspbian"
    else
        log "OS $OS is not supported, skipping upgrade"
        exit 0
    fi
}

function internetAndDnsActive() {
    # Check if internet and DNS are active
    if ! ping -c 1 google.com >/dev/null 2>&1; then
        log "No internet connection"
        exit 1
    fi
}

# Runs a command and logs its output. Returns the status of the command, not the one of tee
function runLogged() {
    "$@" 2>&1 | tee -a "${LOG_FILE}"
    return "${PIPESTATUS[0]}"
}

function isDockerRunning() {
    [ -n "$(docker version --format '{{.Server.Version}}' 2>/dev/null)" ]
}

# Installs docker from its repository, replacing the packages of the distribution if there are any.
# Nothing installed is touched until all the new packages are resolved and downloaded
function installDocker() {
    local package keyFile previousRepository=""
    local -a install=(apt-get install "${APT_INSTALL_OPTIONS[@]}" docker-ce "${DOCKER_COMPONENTS[@]}")

    log "Install ca-certificates curl and gnupg"
    runLogged apt-get install -y ca-certificates curl gnupg ||
        log "Failed to install ca-certificates curl and gnupg, continuing with what is installed"

    log "Download and install docker gpg key"
    keyFile=$(mktemp)
    if ! runLogged curl -fsSL "${DOWNLOAD_GPG_URL}" -o "$keyFile" ||
        ! runLogged install -D -m 0644 "$keyFile" "${DOCKER_KEY_FILE}"; then
        rm -f "$keyFile"
        log "Failed to install docker gpg key. Docker was not changed."
        exit 1
    fi
    rm -f "$keyFile"

    log "Add docker repository"
    [ -f "${DOCKER_LIST_FILE}" ] && previousRepository=$(cat "${DOCKER_LIST_FILE}")
    if ! echo "deb [arch=$(dpkg --print-architecture) signed-by=${DOCKER_KEY_FILE}] ${DOWNLOAD_REPO_URL} $(. /etc/os-release && echo "$VERSION_CODENAME") stable" >"${DOCKER_LIST_FILE}"; then
        restoreDockerRepository "$previousRepository"
        log "Failed to add docker repository. Docker was not changed."
        exit 1
    fi

    log "Update the apt packages again"
    # Not fatal: it also fails when an unrelated repository does. The download below fails if docker is not available
    runLogged apt-get update || log "Failed to update the apt packages, continuing with the known ones"

    # A dash at the end tells apt to remove the package, in the same operation that installs the new ones
    for package in "${LEGACY_DOCKER_PACKAGES[@]}"; do
        if isPackageInstalled "$package"; then
            log "$package will be replaced"
            install+=("${package}-")
        fi
    done

    log "Download docker"
    if ! runLogged "${install[@]}" --download-only; then
        restoreDockerRepository "$previousRepository"
        log "Docker cannot be downloaded or installed, apt says why above. Docker was not changed."
        exit 1
    fi

    log "Install docker"
    if ! runLogged "${install[@]}"; then
        if isDockerRunning; then
            log "Failed to install docker. Docker still runs, try again."
        else
            log "Failed to install docker and it does not run. To repair it run: dpkg --configure -a && apt-get --fix-broken install && bash $0 --upgrade"
        fi
        exit 1
    fi

    # The docker.socket of docker.io on Ubuntu outlives its package and does not work anymore, so docker cannot start
    if ! isDockerRunning; then
        log "Docker does not run, restart it with its socket"
        runLogged systemctl reset-failed docker.service docker.socket
        runLogged systemctl restart docker.socket docker.service
    fi
    if ! isDockerRunning; then
        log "Docker was installed but it does not run. To see why run: journalctl -u docker"
        exit 1
    fi
}

# A repository that does not work would break every apt command of the host
#   $1: previous content of the file, empty if there was none
function restoreDockerRepository() {
    if [ -n "$1" ]; then
        echo "$1" >"${DOCKER_LIST_FILE}"
    else
        rm -f "${DOCKER_LIST_FILE}"
    fi
}

function installDockerPackages() {
    log "Installing $*"
    apt-get install -y "$@" 2>&1 | tee -a "${LOG_FILE}"
    if [ "${PIPESTATUS[0]}" -ne 0 ]; then
        log "Failed to install $*."
        exit 1
    fi
}

# A current engine can still be missing Compose or another required component.
function installMissingDockerComponents() {
    local package
    local -a missing=()
    for package in "${DOCKER_COMPONENTS[@]}"; do
        isPackageInstalled "$package" || missing+=("$package")
    done
    if [ "${#missing[@]}" -gt 0 ]; then
        installDockerPackages "${missing[@]}"
    fi
}

# Check if docker-ce is installed through apt and the running version is the latest one
function isDockerUpToDate() {
    getDockerHostVersion
    getDockerLatestVersion
    getIsDockerInstalledThroughApt
    [ $isDockerInstalledThroughApt = true ] && isPackageInstalled docker-ce || return 1
    [ -n "$dockerHostVersion" ] && [ -n "$dockerLatestVersion" ] || return 1
    dpkg --compare-versions "$dockerHostVersion" ge "$dockerLatestVersion"
}

function upgradeDocker() {
    getDowloadUrls

    log "Update the apt packages"
    apt-get update 2>&1 | tee -a ${LOG_FILE}
    if [ "${PIPESTATUS[0]}" -ne 0 ]; then
        log "Failed to update the apt packages, continuing with the known ones"
    fi

    if isDockerUpToDate; then
        log "Docker ${dockerHostVersion} is already up to date, skipping its installation"
        installMissingDockerComponents
    else
        internetAndDnsActive
        installDocker
    fi

    addDockerToUnattendedUpgrades
    aliasDockerCompose
    log "Docker upgrade finished"
}

case $1 in
--check)
    getDockerHostVersion
    getDockerLatestVersion
    getIsDockerInstalledThroughApt
    getIsDockerInUnattendedUpgrades
    echo -n "{\"isDockerInstalledThroughApt\": \"${isDockerInstalledThroughApt}\", \"isDockerInUnattendedUpgrades\": \"${isDockerInUnattendedUpgrades}\", \"dockerHostVersion\": \"${dockerHostVersion}\", \"dockerLatestVersion\": \"${dockerLatestVersion}\"}"
    ;;
--upgrade)
    upgradeDocker
    ;;
*)
    log "Invalid argument"
    exit 1
    ;;
esac

exit 0
