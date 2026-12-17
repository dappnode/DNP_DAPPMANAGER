#!/bin/bash
# Runs inside the container started by run.sh.
#
# Boots a real Debian 11 machine in QEMU, sets it up like a Dappnode host (docker from
# its apt repository, a container that restarts by itself, the host script and its
# systemd service at their real paths) and upgrades it twice through the service:
# 11 -> 12 -> 13. After each upgrade the machine must reboot by itself into the new
# release and kernel, with docker and the container running again.
#
# It is not a full Dappnode install: the Dappnode packages are not on the machine.
set -Eeuo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
HOST_SCRIPTS_DIR=$(cd "${SCRIPT_DIR}/../../../hostScripts" && pwd)
HOST_SERVICES_DIR=$(cd "${SCRIPT_DIR}/../../../hostServices" && pwd)
OUTPUT_DIR=${E2E_OUTPUT_DIR:?E2E_OUTPUT_DIR is required}
WORK_DIR=${E2E_WORK_DIR:-/var/tmp/e2e}

IMAGE_BASE_URL="https://cloud.debian.org/images/cloud/bullseye/latest"
IMAGE_NAME="debian-11-generic-amd64.qcow2"
SSH_PORT=2222
VM_MEMORY_MB=${E2E_VM_MEMORY_MB:-4096}
VM_CPUS=${E2E_VM_CPUS:-2}
BOOT_TIMEOUT_SECONDS=${E2E_BOOT_TIMEOUT_SECONDS:-600}
UPGRADE_TIMEOUT_SECONDS=${E2E_UPGRADE_TIMEOUT_SECONDS:-2400}

GUEST_SCRIPT=/usr/src/dappnode/DNCORE/scripts/host/os_upgrade.sh
GUEST_LOG=/usr/src/dappnode/logs/os_upgrade.log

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

log "Downloading ${IMAGE_NAME}"
curl -fsSL --retry 3 -o "$IMAGE_NAME" "${IMAGE_BASE_URL}/${IMAGE_NAME}"
curl -fsSL --retry 3 -o SHA512SUMS "${IMAGE_BASE_URL}/SHA512SUMS"
grep " ${IMAGE_NAME}\$" SHA512SUMS | sha512sum --check --status

# A larger disk on top of the image: the first boot grows the root filesystem into it
qemu-img create -q -f qcow2 -F qcow2 -b "$IMAGE_NAME" disk.qcow2 30G

ssh-keygen -q -t ed25519 -N "" -f id_ed25519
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

acceleration=(-accel "tcg,thread=multi")
if [ -r /dev/kvm ] && [ -w /dev/kvm ]; then
    acceleration=(-accel kvm -cpu host)
else
    log "[WARN] No KVM access, using slow emulation"
fi

# The guest reboots inside the same QEMU process, so the serial log covers every boot
log "Starting the machine"
qemu-system-x86_64 \
    "${acceleration[@]}" \
    -m "$VM_MEMORY_MB" \
    -smp "$VM_CPUS" \
    -display none \
    -serial "file:${OUTPUT_DIR}/serial.log" \
    -drive "file=${WORK_DIR}/disk.qcow2,format=qcow2,if=virtio" \
    -drive "file=${WORK_DIR}/seed.iso,format=raw,if=virtio,readonly=on" \
    -nic "user,model=virtio-net-pci,hostfwd=tcp:127.0.0.1:${SSH_PORT}-:22" \
    -daemonize \
    -pidfile "${WORK_DIR}/qemu.pid"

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
docker run -d --restart unless-stopped --name canary alpine:3.18.2 sleep infinity >/dev/null
mkdir -p /usr/src/dappnode/DNCORE/scripts/host
GUEST

to_guest "${HOST_SCRIPTS_DIR}/os_upgrade.sh" /tmp/os_upgrade.sh
to_guest "${HOST_SERVICES_DIR}/os-upgrade.service" /tmp/os-upgrade.service
guest "sudo install -m 0755 /tmp/os_upgrade.sh ${GUEST_SCRIPT} && sudo install -m 0644 /tmp/os-upgrade.service /etc/systemd/system/os-upgrade.service && sudo systemctl daemon-reload"
expect "canary container running before the upgrade" "$(guest "sudo docker inspect -f '{{.State.Running}}' canary")" true

#######################
####### UPGRADE #######
#######################

# from, to, expected kernel prefix, next target after it
upgrade_once() {
    local from="$1" to="$2" kernel_prefix="$3" next="$4"
    local boot_id status state deadline new_boot_id=""

    log "Upgrading ${from} to ${to}"
    expect "${from}: check offers ${to}" "$(guest "sudo bash ${GUEST_SCRIPT} --check" | field targetCodename)" "$to"
    boot_id=$(guest "cat /proc/sys/kernel/random/boot_id")
    # Exactly how the dappmanager starts it
    guest "sudo systemctl start --no-block os-upgrade.service"

    # The machine must reboot by itself. A failed upgrade does not reboot: stop waiting
    deadline=$((SECONDS + UPGRADE_TIMEOUT_SECONDS))
    while [ "$SECONDS" -lt "$deadline" ]; do
        sleep 20
        status=$(guest "sudo bash ${GUEST_SCRIPT} --status" 2>/dev/null) || continue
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
    status=$(guest "sudo bash ${GUEST_SCRIPT} --status" || true)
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
    expect "${from} -> ${to}: the upgrade service did not fail" "$(guest 'systemctl is-failed os-upgrade.service' || true)" inactive
    expect "${to}: next release offered" "$(guest "sudo bash ${GUEST_SCRIPT} --check" | field targetCodename)" "$next"
    guest "uname -r; sudo docker version --format '{{.Server.Version}}'" | sed 's/^/      /'
    collect_logs
    cp "${OUTPUT_DIR}/os_upgrade.log" "${OUTPUT_DIR}/os_upgrade-${from}-to-${to}.log" 2>/dev/null || true
}

upgrade_once bullseye bookworm "6\.1\." trixie
# Do not chain a second upgrade on a machine that is not where it should be
[ "$fail" -eq 0 ] && upgrade_once bookworm trixie "6\.12\." ""
