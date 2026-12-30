exec {pause}<> <(:)
( for _ in $(seq 1 3000); do sleep 20 & done ) > /dev/null 2>&1 &
spawner=$!
read -rt 10 -u "$pause"
processes=(/proc/[0-9]*)
echo "RESULT forks alive=${#processes[@]}"
kill -9 "$spawner" 2> /dev/null
