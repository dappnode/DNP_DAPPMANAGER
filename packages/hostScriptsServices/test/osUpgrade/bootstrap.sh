#!/bin/bash
# Runs in the outer container. Builds a Debian 11 root like the one the Debian installer
# leaves (merged /usr) on a volume, because the /usr merge of Debian 12 cannot run on the
# overlay filesystem of a container, and runs one scenario inside it.
set -euo pipefail
TARGET=/target

apt-get update -qq >/dev/null
apt-get install -y -qq debootstrap >/dev/null 2>&1
debootstrap --merged-usr --variant=minbase --include=ca-certificates,curl bullseye "$TARGET" http://deb.debian.org/debian >/dev/null

{
    echo "deb http://deb.debian.org/debian bullseye main"
    echo "deb http://deb.debian.org/debian-security bullseye-security main"
    echo "deb http://deb.debian.org/debian bullseye-updates main"
} >"$TARGET/etc/apt/sources.list"

# There is no init system in this root: packages must not try to start services
printf '#!/bin/sh\nexit 101\n' >"$TARGET/usr/sbin/policy-rc.d"
chmod +x "$TARGET/usr/sbin/policy-rc.d"

mount -t proc proc "$TARGET/proc"
mount -t sysfs sys "$TARGET/sys"
mount --rbind /dev "$TARGET/dev"
cp /os_upgrade.sh /scenarios.sh "$TARGET/"

chroot "$TARGET" /bin/bash /scenarios.sh "$1"
