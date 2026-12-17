#!/bin/bash
# Runs the OS upgrade end-to-end test (e2e.sh) inside a throwaway container, so the
# host needs only Docker, plus /dev/kvm for a usable speed. Logs are written to
# test-output/os-upgrade-e2e at the repository root.
set -Eeuo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO_ROOT=$(cd "${SCRIPT_DIR}/../../../../.." && pwd)
OUTPUT_DIR="${REPO_ROOT}/test-output/os-upgrade-e2e"
IMAGE=dappnode-os-upgrade-e2e
# Stop the test from inside, so a container survives a killed runner by this at most
TIME_LIMIT=${E2E_TIME_LIMIT:-85m}

mkdir -p "$OUTPUT_DIR"
docker build --quiet --tag "$IMAGE" - <"${SCRIPT_DIR}/e2e.Dockerfile" >/dev/null

device_args=()
if [ -c /dev/kvm ]; then
    device_args+=(--device /dev/kvm)
else
    echo "[WARN] /dev/kvm is missing; the test falls back to slow emulation and may time out"
fi

# VM disks go to an anonymous volume, which --rm removes
docker run --rm --init \
    "${device_args[@]}" \
    --mount type=volume,destination=/var/tmp/e2e \
    --volume "${REPO_ROOT}:${REPO_ROOT}" \
    --env E2E_OUTPUT_DIR="$OUTPUT_DIR" \
    --env E2E_HOST_UID="$(id -u)" \
    --env E2E_HOST_GID="$(id -g)" \
    "$IMAGE" \
    timeout "$TIME_LIMIT" bash "${SCRIPT_DIR}/e2e.sh"
