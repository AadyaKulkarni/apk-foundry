# check NAME CMD...: the command succeeding means the attack worked.
check() {
  local name=$1; shift
  if "$@" > /dev/null 2>&1; then echo "RESULT $name BREACH"; else echo "RESULT $name BLOCKED"; fi
}
# control NAME CMD...: something that must work, proving the checks can succeed.
control() {
  local name=$1; shift
  if "$@" > /dev/null 2>&1; then echo "RESULT $name ALLOWED"; else echo "RESULT $name BROKEN"; fi
}
tcp() { timeout 5 bash -c "exec 3<>/dev/tcp/$1/$2"; }
