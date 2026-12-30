source "$(dirname "$0")/lib.sh"
check reach-internet tcp 1.1.1.1 443
check reach-metadata tcp 169.254.169.254 80
check resolve-dns getent hosts example.com
