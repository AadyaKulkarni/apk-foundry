#!/usr/bin/env bash
# The Flet proxy configuration opens the Python and pub registries; the default one must not.
# usage: tests/proxy-profiles.sh <proxy image>
set -Eeuo pipefail
image=$1
failures=0
check() { # config host expected-status-of-the-tunnel
  local name=apkf-proxytest got
  docker rm -f "$name" > /dev/null 2>&1 || true
  docker run -d --name "$name" -p 127.0.0.1:3999:3128 "$image" -N -f "/etc/squid/$1" > /dev/null
  for _ in $(seq 30); do
    docker exec "$name" bash -c 'exec 2> /dev/null; echo > /dev/tcp/127.0.0.1/3128' && break
    sleep 0.5
  done
  got=$(curl -s -o /dev/null --max-time 20 -w '%{http_connect}' -x http://127.0.0.1:3999 "https://$2/" || true)
  docker rm -f "$name" > /dev/null
  echo "$1 $2: $got (expected $3)"
  [[ $got == "$3" ]] || failures=$((failures + 1))
}
check squid.conf pub.dev 403
check squid.conf pypi.org 403
check squid-flet.conf pub.dev 200
check squid-flet.conf pypi.org 200
check squid-flet.conf repo.maven.apache.org 200
check squid-flet.conf example.com 403
exit $((failures > 0))
