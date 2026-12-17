# Tools the OS upgrade end-to-end test runs with; see run.sh.
FROM ubuntu:24.04

RUN apt-get update && \
    apt-get install -y --no-install-recommends \
        qemu-system-x86 qemu-utils cloud-image-utils openssh-client sshpass socat curl ca-certificates \
        libarchive-tools cpio gzip && \
    rm -rf /var/lib/apt/lists/*
