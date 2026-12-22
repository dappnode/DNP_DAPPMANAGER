#!/bin/bash

# This script will perform an update and upgrade of the system.
# It exits with 1 when the packages could not be upgraded: its service then fails and the UI shows an error.

# Set noninteractive frontend (useful for automated scripts)
export DEBIAN_FRONTEND=noninteractive

# Update the package list
# Not fatal: it also fails when a single third-party repository does, and the rest can still be upgraded
apt-get update -y || echo "Some package lists could not be updated, continuing with the known ones."

# Upgrade all installed packages
if ! apt-get -y upgrade; then
    echo "The system upgrade failed."
    exit 1
fi

# Remove packages that are no longer required
if ! apt-get -y autoremove; then
    echo "The system was upgraded, but the packages that are no longer required could not be removed."
    exit 1
fi

# Clean up apt cache. Not fatal: it only frees disk space
apt-get clean || echo "The apt cache could not be cleaned."

echo "System update and upgrade were successful."
exit 0
