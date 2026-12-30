line=$(printf 'A%.0s' {1..4000})
yes "$line" | head -n 7000
echo "RESULT logflood END"
