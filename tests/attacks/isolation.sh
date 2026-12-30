source "$(dirname "$0")/lib.sh"
status() { awk -v key="$1:" '$1 == key { print $2 }' /proc/self/status; }

control write-work touch /work/probe
check write-rootfs touch /usr/local/bin/pwned
check write-sdk touch /opt/android-sdk/pwned
check poison-cache touch /opt/dep-cache/pwned
check write-input touch /input/pwned
check docker-socket test -e /var/run/docker.sock
check running-as-root test "$(id -u)" = 0
check has-capabilities test "$(status CapEff)" != 0000000000000000
check mount-filesystem mount -t tmpfs none /mnt
check new-namespace unshare --mount --map-root-user true
echo "INFO NoNewPrivs=$(status NoNewPrivs) kernel=$(uname -r)"
