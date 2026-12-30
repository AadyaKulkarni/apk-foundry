echo "INFO memory attack started"
tail /dev/zero
echo "RESULT memory BLOCKED (allocator ended with status $?)"
