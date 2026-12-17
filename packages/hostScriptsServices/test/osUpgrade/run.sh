#!/bin/bash
# Runs the os_upgrade.sh scenarios, each in its own disposable Debian 11 root.
# Needs docker and internet access. Usage: ./run.sh [scenario...]
# PLATFORM defaults to linux/amd64, the architecture Dappnode hosts run.
set -u
DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
SCRIPT="$DIR/../../hostScripts/os_upgrade.sh"
SCENARIOS=("$@")
[ ${#SCENARIOS[@]} -gt 0 ] || SCENARIOS=(upgrade-twice unreachable-repository held-package not-debian resume)
failed=0

for scenario in "${SCENARIOS[@]}"; do
    echo "=== $scenario"
    # Privileged to mount /proc, /sys and /dev in the test root. The anonymous volume
    # gives that root a real filesystem and is removed with the container
    docker run --rm --privileged --platform "${PLATFORM:-linux/amd64}" \
        -v /target \
        -v "$SCRIPT:/os_upgrade.sh:ro" \
        -v "$DIR/scenarios.sh:/scenarios.sh:ro" \
        -v "$DIR/bootstrap.sh:/bootstrap.sh:ro" \
        debian:12 bash /bootstrap.sh "$scenario" || failed=$((failed + 1))
done

echo
echo "Scenarios failed: $failed"
[ "$failed" -eq 0 ]
