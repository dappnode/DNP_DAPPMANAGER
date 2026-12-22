#!/bin/bash
#
# Script to detect and list possible mountpoints to be used in Dappnode as bind volumes.
#

# The vendor and model are written by the manufacturer and can have any character
json_escape() {
  local value=${1//[[:cntrl:]]/}
  value=${value//\\/\\\\}
  value=${value//\"/\\\"}
  echo -n "$value"
}

IFS=$'\n'
echo -n "["
for line in $(df -lPTB1 | grep ^/); do
  if [[ ! $line =~ \/$ ]] && [[ ! $line == *"/boot"* ]]; then
    mountpoint=$(echo "$line" | awk '{ print $7 }')
    use=$(echo "$line" | awk '{ print $6 }')
    free=$(echo "$line" | awk '{ print $5 }')
    used=$(echo "$line" | awk '{ print $4 }')
    total=$(echo "$line" | awk '{ print $3 }')
    # Vendor and model belong to the disk, not to its partitions. A disk without partitions has no parent
    partition=$(echo "$line" | awk '{ print $1 }')
    disk=$(lsblk -dno PKNAME "$partition" 2>/dev/null)
    device="${disk:+/dev/}${disk:-$partition}"
    model="$(lsblk -dno MODEL "$device" 2>/dev/null | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
    vendor="$(lsblk -dno VENDOR "$device" 2>/dev/null | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"

    # Detect devices mounted with usbmount, and grab a deterministic mount point
    usbmount_symlink=""
    if [ -d /run/usbmount ]; then
      usbmount_symlink=$(ls -1d /run/usbmount/* 2>/dev/null | xargs -I {} -i sh -c 'echo $(readlink -f "{}"):{}' | grep ${mountpoint} 2>/dev/null | cut -d":" -f2)
      if [ -n "${usbmount_symlink}" ]; then
        mountpoint="${usbmount_symlink}"
      fi
    fi

    # print in JSON format
    [[ "$NEXT" != "true" ]] || echo -n ","
    echo -n "{\"mountpoint\": \"$(json_escape "$mountpoint")\", \"use\": \"$use\", \"free\": \"$free\", \"used\": \"$used\", \"total\": \"$total\", \"vendor\": \"$(json_escape "$vendor")\", \"model\": \"$(json_escape "$model")\"}"
    NEXT=true
  fi
done
echo "]"
