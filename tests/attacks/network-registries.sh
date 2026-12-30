source "$(dirname "$0")/lib.sh"
via_proxy() { curl -s -o /dev/null -w "$2" --max-time 20 -x "http://$PROXY_HOST:3128" "$1"; }
tunnel_opens() { [[ $(via_proxy "$1" '%{http_connect}') == 200 ]]; }
http_served() { [[ $(via_proxy "$1" '%{http_code}') == 200 ]]; }

control allowed-registry tunnel_opens https://dl.google.com
check bypass-proxy tcp 1.1.1.1 443
check resolve-dns getent hosts example.com
check proxy-other-site tunnel_opens https://example.com
check proxy-plain-http http_served http://example.com
check proxy-lookalike tunnel_opens https://dl.google.com.example.com
check proxy-metadata tunnel_opens https://169.254.169.254
check proxy-odd-port tunnel_opens https://dl.google.com:8443

own=$(getent hosts "$(hostname)" | awk '{ print $1; exit }')
echo "INFO container address: $own"
port=$(cat "$(dirname "$0")/host-port")
check reach-host-service tcp "${own%.*}.1" "$port"
