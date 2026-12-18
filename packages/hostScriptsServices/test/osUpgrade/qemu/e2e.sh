#!/bin/bash
# Runs inside the container started by run.sh.
#
# Boots a real Debian 11 machine in QEMU and upgrades it twice through the host script
# and its systemd service, at their real paths: 11 -> 12 -> 13. After each upgrade the
# machine must reboot by itself into the new release and kernel, with docker and its
# containers running again.
#
# E2E_MODE chooses the machine:
#   cloud-image (default): a Debian 11 cloud image with docker added from its apt
#     repository. Quick, but it is not a Dappnode.
#   dappnode-iso: a Dappnode installed from one of its old unattended Debian 11 ISOs
#     (E2E_DAPPNODE_ISO_URL), with the partitions, boot loader, packages and Dappnode
#     core that those installs have.
set -Eeuo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
HOST_SCRIPTS_DIR=$(cd "${SCRIPT_DIR}/../../../hostScripts" && pwd)
HOST_SERVICES_DIR=$(cd "${SCRIPT_DIR}/../../../hostServices" && pwd)
OUTPUT_DIR=${E2E_OUTPUT_DIR:?E2E_OUTPUT_DIR is required}
WORK_DIR=${E2E_WORK_DIR:-/var/tmp/e2e}

MODE=${E2E_MODE:-cloud-image}
IMAGE_BASE_URL="https://cloud.debian.org/images/cloud/bullseye/latest"
IMAGE_NAME="debian-11-generic-amd64.qcow2"
DAPPNODE_ISO_URL=${E2E_DAPPNODE_ISO_URL:-https://github.com/dappnode/DAppNode/releases/download/v0.2.73/DAppNode-v0.2.73-debian-bullseye-amd64-unattended.iso}
# Password the Dappnode ISO gives the dappnode user
DAPPNODE_ISO_PASSWORD=${E2E_SSH_PASSWORD:-dappnode.s0}
DAPPMANAGER_CONTAINER="DAppNodeCore-dappmanager.dnp.dappnode.eth"
SSH_PORT=2222
INSTALL_TIMEOUT_SECONDS=${E2E_INSTALL_TIMEOUT_SECONDS:-2700}
FIRST_BOOT_TIMEOUT_SECONDS=${E2E_FIRST_BOOT_TIMEOUT_SECONDS:-1200}
VM_MEMORY_MB=${E2E_VM_MEMORY_MB:-4096}
VM_CPUS=${E2E_VM_CPUS:-2}
BOOT_TIMEOUT_SECONDS=${E2E_BOOT_TIMEOUT_SECONDS:-600}
UPGRADE_TIMEOUT_SECONDS=${E2E_UPGRADE_TIMEOUT_SECONDS:-2400}

GUEST_SCRIPT=/usr/src/dappnode/DNCORE/scripts/host/os_upgrade.sh
GUEST_LOG=/usr/src/dappnode/logs/os_upgrade.log
GUEST_STATUS=/usr/src/dappnode/logs/os_upgrade.status
# Copy of the upgrade files that nothing in the guest touches
GUEST_KEEP_DIR=/var/lib/os-upgrade-e2e

pass=0
fail=0

log() {
    echo "$(date '+%H:%M:%S') $1"
}

expect() { # description, actual, expected
    if [ "$2" = "$3" ]; then
        pass=$((pass + 1))
        printf 'PASS  %s\n' "$1"
    else
        fail=$((fail + 1))
        printf 'FAIL  %s: got "%s", wanted "%s"\n' "$1" "$2" "$3"
    fi
}

field() { sed -n "s/.*\"$1\": \"\([^\"]*\)\".*/\1/p"; } # reads one field of a flat json from stdin

guest() {
    ssh -i "${WORK_DIR}/id_ed25519" -p "$SSH_PORT" \
        -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR \
        -o ConnectTimeout=5 -o BatchMode=yes \
        dappnode@127.0.0.1 "$@"
}

# First contact with a Dappnode ISO install, which only accepts its password
password_guest() {
    SSHPASS="$DAPPNODE_ISO_PASSWORD" sshpass -e ssh -p "$SSH_PORT" \
        -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR \
        -o ConnectTimeout=5 -o PubkeyAuthentication=no -o PreferredAuthentications=password \
        dappnode@127.0.0.1 "$@"
}

# The installer and the first boot only talk to the screen: keep a picture of it
screenshot() { # monitor socket, name
    # The monitor wants the file name before the format
    printf 'screendump %s -f png\n' "${OUTPUT_DIR}/$2.png" | socat - "UNIX-CONNECT:$1" >>"${OUTPUT_DIR}/monitor.log" 2>&1 || true
    sleep 2
    [ -s "${OUTPUT_DIR}/$2.png" ] || echo "[WARN] Could not take the screenshot $2"
}

wait_for_guest() { # timeout seconds, command
    local deadline=$((SECONDS + $1))
    until guest "$2" >/dev/null 2>&1; do
        [ "$SECONDS" -lt "$deadline" ] || return 1
        sleep 15
    done
}

guest_codename() {
    guest "sed -n 's/^VERSION_CODENAME=//p' /etc/os-release"
}

to_guest() { # local file, guest path
    scp -i "${WORK_DIR}/id_ed25519" -P "$SSH_PORT" \
        -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR \
        "$1" "dappnode@127.0.0.1:$2"
}

wait_for_ssh() { # timeout seconds
    local deadline=$((SECONDS + $1))
    until guest true 2>/dev/null; do
        [ "$SECONDS" -lt "$deadline" ] || return 1
        sleep 5
    done
}

collect_logs() {
    guest "sudo cat ${GUEST_LOG}" >"${OUTPUT_DIR}/os_upgrade.log" 2>/dev/null || true
    guest "sudo journalctl -b -u os-upgrade.service -u docker.service --no-pager" >"${OUTPUT_DIR}/journal.log" 2>/dev/null || true
}

finish() {
    local code=$?
    collect_logs
    [ -f "${WORK_DIR}/qemu.pid" ] && kill "$(cat "${WORK_DIR}/qemu.pid")" 2>/dev/null || true
    chown -R "${E2E_HOST_UID:-0}:${E2E_HOST_GID:-0}" "$OUTPUT_DIR" 2>/dev/null || true
    echo
    echo "RESULT: $pass passed, $fail failed"
    [ "$code" -eq 0 ] && [ "$fail" -eq 0 ] && [ "$pass" -gt 0 ] && exit 0
    echo "--- last lines of the upgrade log"
    tail -n 40 "${OUTPUT_DIR}/os_upgrade.log" 2>/dev/null || true
    exit 1
}
trap finish EXIT

#######################
######## SETUP ########
#######################

mkdir -p "$WORK_DIR" "$OUTPUT_DIR"
cd "$WORK_DIR"
ssh-keygen -q -t ed25519 -N "" -f id_ed25519

acceleration=(-accel "tcg,thread=multi")
if [ -r /dev/kvm ] && [ -w /dev/kvm ]; then
    acceleration=(-accel kvm -cpu host)
else
    log "[WARN] No KVM access, using slow emulation"
fi

# Boots disk.qcow2. The guest reboots inside the same QEMU process, so the serial log
# covers every boot. Extra arguments are passed to QEMU
start_machine() {
    qemu-system-x86_64 \
        "${acceleration[@]}" \
        -m "$VM_MEMORY_MB" \
        -smp "$VM_CPUS" \
        -display none \
        -serial "file:${OUTPUT_DIR}/serial.log" \
        -monitor "unix:${WORK_DIR}/monitor.sock,server=on,wait=off" \
        -drive "file=${WORK_DIR}/disk.qcow2,format=qcow2,if=virtio" \
        -nic "user,model=virtio-net-pci,hostfwd=tcp:127.0.0.1:${SSH_PORT}-:22" \
        -daemonize \
        -pidfile "${WORK_DIR}/qemu.pid" \
        "$@"
}

setup_cloud_image() {
    log "Downloading ${IMAGE_NAME}"
    curl -fsSL --retry 3 -o "$IMAGE_NAME" "${IMAGE_BASE_URL}/${IMAGE_NAME}"
    curl -fsSL --retry 3 -o SHA512SUMS "${IMAGE_BASE_URL}/SHA512SUMS"
    grep " ${IMAGE_NAME}\$" SHA512SUMS | sha512sum --check --status

    # A larger disk on top of the image: the first boot grows the root filesystem into it
    qemu-img create -q -f qcow2 -F qcow2 -b "$IMAGE_NAME" disk.qcow2 30G

    {
        echo "#cloud-config"
        echo "users:"
        echo "  - name: dappnode"
        echo "    sudo: ALL=(ALL) NOPASSWD:ALL"
        echo "    shell: /bin/bash"
        echo "    ssh_authorized_keys:"
        echo "      - $(cat id_ed25519.pub)"
    } >user-data
    {
        echo "instance-id: dappnode-os-upgrade-e2e"
        echo "local-hostname: dappnode-e2e"
    } >meta-data
    cloud-localds seed.iso user-data meta-data

    log "Starting the machine"
    start_machine -drive "file=${WORK_DIR}/seed.iso,format=raw,if=virtio,readonly=on"
    wait_for_ssh "$BOOT_TIMEOUT_SECONDS" || {
        echo "The machine did not answer over SSH"
        exit 1
    }
    guest "sudo cloud-init status --wait" >/dev/null 2>&1 || true
    expect "starts on Debian 11" "$(guest_codename)" bullseye

    log "Setting the machine up like a Dappnode host"
    # Docker from its apt repository, as scripts/dappnode_install_pre.sh of the installer does.
    # The key is fetched here: an end-of-life release may no longer be able to install curl
    curl -fsSL --retry 3 -o docker.asc https://download.docker.com/linux/debian/gpg
    to_guest docker.asc /tmp/docker.asc
    guest "sudo bash -s" <<'GUEST'
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
codename=$(sed -n 's/^VERSION_CODENAME=//p' /etc/os-release)
install -m 0755 -d /etc/apt/keyrings
install -m 0644 /tmp/docker.asc /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian ${codename} stable" >/etc/apt/sources.list.d/docker.list
apt-get update -qq || true
# Without the recommended packages (git and others): the security repository of Debian 11
# has lost files they need, so today they fail to download
apt-get install -y -qq --no-install-recommends docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin >/dev/null
# Dappnode Core adds these to the host. The security repository of Debian 11 has lost
# packages they depend on, so today they may not install: the host is then tested without them
apt-get install -y -qq needrestart unattended-upgrades >/dev/null 2>&1 ||
    echo "[INFO] needrestart and unattended-upgrades can no longer be installed on this release"
GUEST
}

setup_dappnode_iso() {
    local installer_pid deadline

    log "Downloading $(basename "$DAPPNODE_ISO_URL")"
    curl -fsSL --retry 3 -o dappnode.iso "$DAPPNODE_ISO_URL"
    qemu-img create -q -f qcow2 disk.qcow2 40G

    # The ISO can no longer be installed as it is: it asks for the kernel headers of the
    # kernel it shipped with and for the Debian 11 security repository, and neither is
    # complete anymore. Those two install-time settings are overridden by appending a
    # preseed file to its installer, which is then started directly. Everything else,
    # including the Dappnode files on the ISO, is used untouched
    log "Preparing the installer"
    mkdir -p iso-files preseed-override
    bsdtar -xf dappnode.iso -C iso-files install.amd/vmlinuz install.amd/initrd.gz
    zcat iso-files/install.amd/initrd.gz | cpio -i --quiet --to-stdout preseed.cfg >preseed.orig
    grep -q '^d-i pkgsel/include' preseed.orig
    # shellcheck disable=SC2016
    sed -e 's/ linux-headers-\$(uname -r)//' preseed.orig >preseed-override/preseed.cfg
    echo "d-i apt-setup/services-select multiselect" >>preseed-override/preseed.cfg
    (cd preseed-override && echo preseed.cfg | cpio -o -H newc --quiet | gzip) >preseed-override.cpio.gz
    cat iso-files/install.amd/initrd.gz preseed-override.cpio.gz >initrd-e2e.gz

    # The unattended installer wipes the only disk. When it finishes it asks for a reboot,
    # which ends this QEMU because of -no-reboot
    log "Installing the Dappnode ISO"
    qemu-system-x86_64 \
        "${acceleration[@]}" \
        -m "$VM_MEMORY_MB" \
        -smp "$VM_CPUS" \
        -display none \
        -monitor "unix:${WORK_DIR}/installer-monitor.sock,server=on,wait=off" \
        -drive "file=${WORK_DIR}/disk.qcow2,format=qcow2,if=virtio" \
        -cdrom "${WORK_DIR}/dappnode.iso" \
        -kernel iso-files/install.amd/vmlinuz \
        -initrd initrd-e2e.gz \
        -append "vga=788 FRONTEND_BACKGROUND=dark --- quiet" \
        -nic "user,model=virtio-net-pci" \
        -no-reboot &
    installer_pid=$!
    local started=$SECONDS next_shot=60 minutes shot last_sum="" same=0 sum
    deadline=$((SECONDS + INSTALL_TIMEOUT_SECONDS))
    while kill -0 "$installer_pid" 2>/dev/null; do
        if [ "$SECONDS" -ge "$deadline" ] || [ "$same" -ge 3 ]; then
            # The installer keeps its log on the fourth console
            printf 'sendkey alt-f4\n' | socat - "UNIX-CONNECT:${WORK_DIR}/installer-monitor.sock" >/dev/null 2>&1 || true
            sleep 3
            screenshot "${WORK_DIR}/installer-monitor.sock" installer-log
            kill "$installer_pid" 2>/dev/null || true
            echo "The installer stopped making progress, see the installer-*.png pictures"
            exit 1
        fi
        # Pictures along the way show where a stuck installer stopped. The same picture
        # three times in a row means it is waiting on an error
        if [ $((SECONDS - started)) -ge "$next_shot" ]; then
            minutes=$(((SECONDS - started) / 60))
            shot="installer-$(printf '%02d' "$minutes")min"
            screenshot "${WORK_DIR}/installer-monitor.sock" "$shot"
            sum=$(md5sum "${OUTPUT_DIR}/${shot}.png" 2>/dev/null | cut -d' ' -f1)
            if [ -n "$sum" ] && [ "$sum" = "$last_sum" ]; then same=$((same + 1)); else same=0; fi
            last_sum=$sum
            next_shot=$((next_shot + 180))
        fi
        sleep 10
    done
    log "The installer finished"

    log "Starting the installed Dappnode"
    start_machine
    deadline=$((SECONDS + BOOT_TIMEOUT_SECONDS))
    until password_guest true 2>/dev/null; do
        if [ "$SECONDS" -ge "$deadline" ]; then
            screenshot "${WORK_DIR}/monitor.sock" first-boot-no-ssh
            echo "The installed Dappnode did not answer over SSH, see first-boot-no-ssh.png"
            exit 1
        fi
        sleep 5
    done
    # From here on, the key and sudo without a password, like in the cloud image
    password_guest "mkdir -p ~/.ssh && chmod 700 ~/.ssh && cat >>~/.ssh/authorized_keys" <id_ed25519.pub
    guest "sudo -S -p '' sh -c 'echo \"dappnode ALL=(ALL) NOPASSWD:ALL\" >/etc/sudoers.d/e2e'" <<<"$DAPPNODE_ISO_PASSWORD"
    expect "installed from the ISO on Debian 11" "$(guest_codename)" bullseye
    # Real installs have the security and updates repositories, left out above only to
    # get through the installer
    guest "sudo bash -s" <<'GUEST'
set -euo pipefail
grep -q 'bullseye-security' /etc/apt/sources.list || {
    echo "deb http://security.debian.org/debian-security bullseye-security main contrib non-free"
    echo "deb http://deb.debian.org/debian/ bullseye-updates main contrib non-free"
} >>/etc/apt/sources.list
GUEST

    # The first boot loads the Dappnode packages and then runs a self-test on the screen
    # that waits for a key. The test is skipped: reboot once the packages are loaded
    log "Waiting for the first boot to load the Dappnode packages"
    # Done when the self-test is on screen, or the first boot script has ended in any way.
    # The brackets keep pgrep from matching this very command
    if ! wait_for_guest "$FIRST_BOOT_TIMEOUT_SECONDS" "pgrep -f '[d]appnode_test_install.sh' || ! test -e /usr/src/dappnode/.firstboot || systemctl show -p SubState --value rc-local.service | grep -qE 'exited|failed'"; then
        screenshot "${WORK_DIR}/monitor.sock" first-boot-timeout
        guest "sudo tail -n 40 /usr/src/dappnode/logs/install.log /usr/src/dappnode/install.log 2>/dev/null" || true
        echo "The first boot did not load the Dappnode packages, see first-boot-timeout.png"
        exit 1
    fi
    screenshot "${WORK_DIR}/monitor.sock" first-boot
    guest "sudo rm -f /usr/src/dappnode/.firstboot; sudo systemctl reboot" || true
    sleep 20
    wait_for_ssh "$BOOT_TIMEOUT_SECONDS" || {
        echo "The Dappnode did not come back after its first reboot"
        exit 1
    }

    log "Waiting for the Dappnode core to start"
    if ! wait_for_guest "$FIRST_BOOT_TIMEOUT_SECONDS" "sudo docker ps --format '{{.Names}}' | grep -Fxq ${DAPPMANAGER_CONTAINER}"; then
        screenshot "${WORK_DIR}/monitor.sock" core-timeout
        guest "sudo docker ps -a --format '{{.Names}} {{.Status}}'" || true
        echo "The Dappnode core did not start"
        exit 1
    fi
    expect "dappmanager running before the upgrade" "$(guest "sudo docker inspect -f '{{.State.Running}}' ${DAPPMANAGER_CONTAINER}")" true
    log "The host as the ISO left it:"
    guest "grep -hv '^#' /etc/apt/sources.list /etc/apt/sources.list.d/*.list | grep .; uname -r; sudo docker version --format '{{.Server.Version}}'; lsblk -o NAME,TYPE,SIZE,MOUNTPOINT | head -12; sudo docker ps --format '{{.Names}}'" | sed 's/^/      /'
}

case "$MODE" in
cloud-image) setup_cloud_image ;;
dappnode-iso) setup_dappnode_iso ;;
*)
    echo "Unknown E2E_MODE: $MODE"
    exit 2
    ;;
esac

# A container of our own that must come back after every reboot
guest "sudo docker run -d --restart unless-stopped --name canary alpine:3.18.2 sleep infinity" >/dev/null
guest "sudo mkdir -p /usr/src/dappnode/logs ${GUEST_KEEP_DIR}"

to_guest "${HOST_SCRIPTS_DIR}/os_upgrade.sh" /tmp/os_upgrade.sh
to_guest "${HOST_SERVICES_DIR}/os-upgrade.service" /tmp/os-upgrade.service
guest "sudo install -m 0755 /tmp/os_upgrade.sh ${GUEST_KEEP_DIR}/os_upgrade.sh && sudo install -m 0644 /tmp/os-upgrade.service ${GUEST_KEEP_DIR}/os-upgrade.service"

# Shell commands that put the script and its service where the dappmanager would.
# Repeated before every upgrade: the dappmanager of an old ISO does not know these files,
# and removes the host scripts it does not know every time it starts
INSTALL_UPGRADE_FILES="sudo install -D -m 0755 ${GUEST_KEEP_DIR}/os_upgrade.sh ${GUEST_SCRIPT} && sudo install -m 0644 ${GUEST_KEEP_DIR}/os-upgrade.service /etc/systemd/system/os-upgrade.service && sudo systemctl daemon-reload"

# Runs the kept copy, which is there whatever the dappmanager does
upgrade_script() { # option of os_upgrade.sh
    guest "sudo bash ${GUEST_KEEP_DIR}/os_upgrade.sh $1"
}

expect "canary container running before the upgrade" "$(guest "sudo docker inspect -f '{{.State.Running}}' canary")" true

#######################
####### UPGRADE #######
#######################

# Names of the installed Docker packages, in one line
docker_packages() {
    guest "dpkg-query -W -f='\${db:Status-Abbrev} \${Package}\n' 'docker*' 'containerd*' 2>/dev/null | awk '\$1 == \"ii\" {print \$2}' | sort | tr '\n' ' ' | sed 's/ *\$//'"
}

# Which of the two ways to call compose answer on the host
compose_commands() {
    guest "sudo docker compose version >/dev/null 2>&1 && echo -n 'docker-compose-plugin '; sudo docker-compose version >/dev/null 2>&1 && echo -n 'docker-compose'; true"
}

# from, to, expected kernel prefix, next target after it
upgrade_once() {
    local from="$1" to="$2" kernel_prefix="$3" next="$4"
    local boot_id status state deadline new_boot_id="" docker_packages_before compose_before

    log "Upgrading ${from} to ${to}"
    expect "${from}: check offers ${to}" "$(upgrade_script --check | field targetCodename)" "$to"
    boot_id=$(guest "cat /proc/sys/kernel/random/boot_id")
    docker_packages_before=$(docker_packages)
    echo "      docker packages: ${docker_packages_before}"
    compose_before=$(compose_commands)
    if [ "$MODE" = "dappnode-iso" ]; then
        # The old dappmanager removes our script while it starts: wait until it has been up a minute
        wait_for_guest 300 "sudo docker ps --filter name=${DAPPMANAGER_CONTAINER} --format '{{.Status}}' | grep '^Up' | grep -qv second" || true
    fi
    # Exactly how the dappmanager starts it
    guest "${INSTALL_UPGRADE_FILES} && sudo systemctl start --no-block os-upgrade.service"

    # The machine must reboot by itself. A failed upgrade does not reboot: stop waiting
    deadline=$((SECONDS + UPGRADE_TIMEOUT_SECONDS))
    while [ "$SECONDS" -lt "$deadline" ]; do
        sleep 20
        # Read from the file: after the reboot the script may not be in its place
        status=$(guest "sudo cat ${GUEST_STATUS}" 2>/dev/null) || continue
        state=$(echo "$status" | field state)
        if [ "$state" = "failed" ]; then
            echo "The upgrade failed: $status"
            break
        fi
        new_boot_id=$(guest "cat /proc/sys/kernel/random/boot_id" 2>/dev/null) || continue
        [ "$new_boot_id" != "$boot_id" ] && [ "$state" = "success" ] && break
        log "  ${from} -> ${to}: $(echo "$status" | field step)"
    done

    expect "${from} -> ${to}: the machine rebooted by itself" "$([ -n "$new_boot_id" ] && [ "$new_boot_id" != "$boot_id" ] && echo yes || echo no)" yes
    status=$(upgrade_script --status || true)
    echo "      status: $status"
    expect "${from} -> ${to}: status" "$(echo "$status" | field state)" success
    expect "${from} -> ${to}: release" "$(guest_codename)" "$to"
    expect "${from} -> ${to}: runs the new kernel" "$(guest 'uname -r' | grep -c "^${kernel_prefix}")" 1
    expect "${from} -> ${to}: packages fully installed" "$(guest 'sudo dpkg --audit | wc -l')" 0
    expect "${from} -> ${to}: docker repository switched" "$(guest "grep -c 'debian ${to} stable' /etc/apt/sources.list.d/docker.list")" 1

    # Docker starts its containers a moment after boot
    deadline=$((SECONDS + 180))
    until [ "$(guest "sudo docker inspect -f '{{.State.Running}}' canary" 2>/dev/null)" = "true" ]; do
        [ "$SECONDS" -lt "$deadline" ] || break
        sleep 5
    done
    expect "${from} -> ${to}: docker is active" "$(guest 'systemctl is-active docker')" active
    expect "${from} -> ${to}: canary container running again" "$(guest "sudo docker inspect -f '{{.State.Running}}' canary")" true
    if [ "$MODE" = "dappnode-iso" ]; then
        wait_for_guest 300 "sudo docker ps --format '{{.Names}}' | grep -Fxq ${DAPPMANAGER_CONTAINER}" || true
        expect "${from} -> ${to}: dappmanager running again" "$(guest "sudo docker inspect -f '{{.State.Running}}' ${DAPPMANAGER_CONTAINER}")" true
        guest "sudo docker ps --format '{{.Names}} {{.Status}}'" | sed 's/^/      /'
    fi
    expect "${from} -> ${to}: the upgrade service did not fail" "$(guest 'systemctl is-failed os-upgrade.service' || true)" inactive
    expect "${to}: next release offered" "$(upgrade_script --check | field targetCodename)" "$next"
    # New ones may come with the release, none may go. Except Debian's docker-compose, which
    # gives way to Docker's plugin from Debian 13: compose is checked right after
    expect "${from} -> ${to}: no docker package was removed" "$(LC_ALL=C comm -23 <(tr ' ' '\n' <<<"$docker_packages_before" | grep -vx docker-compose | LC_ALL=C sort) <(docker_packages | tr ' ' '\n' | LC_ALL=C sort) | tr '\n' ' ')" ""
    expect "${from} -> ${to}: compose answers like before" "$(compose_commands)" "$compose_before"
    guest "uname -r; sudo docker version --format '{{.Server.Version}}'" | sed 's/^/      /'
    collect_logs
    cp "${OUTPUT_DIR}/os_upgrade.log" "${OUTPUT_DIR}/os_upgrade-${from}-to-${to}.log" 2>/dev/null || true
}

upgrade_once bullseye bookworm "6\.1\." trixie
# Do not chain a second upgrade on a machine that is not where it should be
[ "$fail" -eq 0 ] && upgrade_once bookworm trixie "6\.12\." ""
